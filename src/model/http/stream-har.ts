import { HttpExchangeView, MessageBody, ViewableEvent } from '../../types';
import { bufferToString } from '../../util/buffer';
import { StreamMessage } from '../events/stream-message';
import {
    generateHarRequest, getHarEntryMetadata, getHarMessageMetadata,
    getHarRequestMetadata, getHarResponseMetadata, HarTimeOrigin, prepareHar
} from './har';
import { getHeaderValue } from './headers';

// A multiple of 3 keeps Base64 padding confined to the final chunk.
const CHUNK_SIZE = 48 * 1024;

function* textChunks(bytes: Buffer) {
    // Preserve BOMs and split multibyte characters, including across chunk boundaries.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        yield decoder.decode(bytes.subarray(i, i + CHUNK_SIZE), { stream: true });
    }
    yield decoder.decode();
}

// We must choose the encoding before writing the opening quote. A binary body
// can contain invalid UTF-8 only at the very end.
function isUtf8(bytes: Buffer) {
    try {
        for (const _ of textChunks(bytes)) { /* validate */ }
        return true;
    } catch (e) {
        if (e instanceof TypeError) return false;
        throw e;
    }
}

function* jsonString(bytes: Buffer, binary: boolean) {
    yield '"';
    if (binary) {
        for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
            yield bufferToString(bytes.subarray(i, i + CHUNK_SIZE), 'base64');
        }
    } else {
        for (const chunk of textChunks(bytes)) {
            yield JSON.stringify(chunk).slice(1, -1);
        }
    }
    yield '"';
}

// Serialize ordinary metadata with JSON.stringify, appending large fields lazily.
function* objectWith(metadata: object, fields: Record<string, Iterable<string>>) {
    const json = JSON.stringify(metadata);
    yield json.slice(0, -1);
    let separator = json === '{}' ? '' : ',';
    for (const [key, value] of Object.entries(fields)) {
        yield separator + JSON.stringify(key) + ':';
        yield* value;
        separator = ',';
    }
    yield '}';
}

function* arrayOf<T>(items: readonly T[], serialize: (item: T) => Iterable<string>) {
    yield '[';
    for (let i = 0; i < items.length; i++) {
        if (i) yield ',';
        yield* serialize(items[i]);
    }
    yield ']';
}

function streamMessages(messages: readonly StreamMessage[], origin: HarTimeOrigin) {
    return arrayOf(messages.slice(), message =>
        objectWith(getHarMessageMetadata(message, origin), {
            data: jsonString(message.content, message.isBinary)
        })
    );
}

async function readBody(body: MessageBody) {
    if (!body.isComplete()) {
        throw new Error('A body is still being received. Wait for it to finish or filter it out.');
    }
    const decoded = await body.waitForDecoding();
    const bytes = decoded ?? (body.isFailed() && body.encodedData);
    if (!bytes) throw new Error('The original body is no longer available.');
    return { bytes, binary: !decoded || !isUtf8(bytes) };
}

async function streamRequest({ request }: HttpExchangeView) {
    const { bytes, binary } = await readBody(request.body);
    // Keep the usual parsed form parameters for small forms. For large forms,
    // postData.text alone preserves the exact body without duplicating it.
    const mimeType = getHeaderValue(request.headers, 'content-type') || 'application/octet-stream';
    if (!binary && bytes.length <= CHUNK_SIZE && mimeType === 'application/x-www-form-urlencoded') {
        return [JSON.stringify(generateHarRequest(request, false, {}))];
    }
    const metadata = getHarRequestMetadata(request);
    if (!bytes.length) return [JSON.stringify(metadata)];
    if (binary) {
        metadata._requestBodyStatus = 'discarded:not-representable';
        return objectWith(metadata, {
            _content: objectWith({ size: bytes.length, encoding: 'base64' }, {
                text: jsonString(bytes, true)
            })
        });
    }
    return objectWith(metadata, {
        postData: objectWith({ mimeType }, { text: jsonString(bytes, false) })
    });
}

async function streamResponse(exchange: HttpExchangeView) {
    const response = getHarResponseMetadata(exchange);
    if (!exchange.response || exchange.response === 'aborted') return [JSON.stringify(response)];

    const { bytes, binary } = await readBody(exchange.response.body);
    const { content, ...metadata } = response;
    content.size = bytes.length;
    if (binary) content.encoding = 'base64';
    return objectWith(metadata, {
        content: objectWith(content, { text: jsonString(bytes, binary) })
    });
}

export async function writeHar(
    events: readonly ViewableEvent[],
    write: (chunk: string) => Promise<void>
) {
    const { log, exchanges } = prepareHar(events, streamMessages);
    const { _rawTunnels, _rtcConnections, _tlsErrors, pages, ...metadata } = log;

    // Batch small fragments and wait for each disk write before producing more.
    let pending = '{"log":' + JSON.stringify(metadata).slice(0, -1) + ',"pages":';
    async function append(parts: Iterable<string>) {
        for (const part of parts) {
            pending += part;
            if (pending.length >= 256 * 1024) {
                await write(pending);
                pending = '';
            }
        }
    }

    await append(arrayOf(pages, page => [JSON.stringify(page)]));
    pending += ',"_tlsErrors":';
    await append(arrayOf(_tlsErrors, error => [JSON.stringify(error)]));
    pending += ',"entries":[';
    for (const [i, exchange] of exchanges.entries()) {
        if (i) pending += ',';
        const { _webSocketMessages, ...entry } = getHarEntryMetadata(exchange, streamMessages);
        const fields: Record<string, Iterable<string>> = {
            request: await streamRequest(exchange),
            response: await streamResponse(exchange)
        };
        if (_webSocketMessages) fields._webSocketMessages = _webSocketMessages;
        await append(objectWith(entry, fields));
    }
    pending += ']';
    if (_rawTunnels) {
        pending += ',"_rawTunnels":';
        await append(arrayOf(_rawTunnels, ({ messages, ...tunnel }) =>
            objectWith(tunnel, { messages })
        ));
    }
    if (_rtcConnections) {
        pending += ',"_rtcConnections":';
        await append(arrayOf(_rtcConnections, ({ dataChannels, ...connection }) =>
            objectWith(connection, {
                dataChannels: arrayOf(dataChannels, ({ messages, ...channel }) =>
                    objectWith(channel, { messages })
                )
            })
        ));
    }
    await write(pending + '}}');
}
