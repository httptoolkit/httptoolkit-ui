import deserializeError from 'deserialize-error';
import { EventEmitter } from 'events';
import type { Har } from '../model/http/har';
import type { SUPPORTED_ENCODING } from 'http-encoding';

import type {
    BackgroundRequest,
    BackgroundResponse,
    DecodeRequest,
    DecodeResponse,
    BuildApiResponse,
    BuildApiRequest,
    TestEncodingsRequest,
    TestEncodingsResponse,
    EncodeRequest,
    EncodeResponse,
    ValidatePKCSRequest,
    ValidatePKCSResponse,
    FormatRequest,
    FormatResponse,
    ParseCertRequest,
    ParseCertResponse,
    ZipExportRequest,
    ZipExportResponse
} from './ui-worker';

import { Headers, Omit } from '../types';
import type { ApiMetadata, ApiSpec } from '../model/api/api-interfaces';
import { WorkerFormatterKey } from './ui-worker-formatters';
import { decodingRequired } from '../model/events/bodies';

const worker = new Worker(new URL('./ui-worker', import.meta.url));

let messageId = 0;
function getId() {
    return messageId++;
}

const emitter = new EventEmitter();

worker.addEventListener('message', (event) => {
    emitter.emit(event.data.id.toString(), event.data);
});

function callApi<
    T extends BackgroundRequest,
    R extends BackgroundResponse
>(request: Omit<T, 'id'>, transfer: any[] = []): Promise<R> {
    const id = getId();

    return new Promise<R>((resolve, reject) => {
        worker.postMessage(Object.assign({ id }, request), transfer);

        emitter.once(id.toString(), (data: R) => {
            if (data.error) {
                reject(deserializeError(data.error));
            } else {
                resolve(data);
            }
        });
    });
}

// Returns an ArrayBuffer containing exactly this buffer's bytes. If the buffer spans the whole of
// its (non-shared) ArrayBuffer, that's returned directly, avoiding a copy. Otherwise, e.g. for a
// view of part of a larger ArrayBuffer, we copy just this buffer's bytes.
const toExactArrayBuffer = (buffer: Buffer): { data: ArrayBuffer, isCopy: boolean } => {
    const backing = buffer.buffer;
    if (
        backing instanceof ArrayBuffer &&
        buffer.byteOffset === 0 &&
        buffer.byteLength === backing.byteLength
    ) {
        return { data: backing, isCopy: false };
    }

    const copy = new Uint8Array(backing, buffer.byteOffset, buffer.byteLength).slice();
    return { data: copy.buffer, isCopy: true };
};

/**
 * Takes a body, asynchronously decodes it and returns the decoded buffer.
 *
 * If decoding is required and the buffer spans its whole ArrayBuffer, that ArrayBuffer is
 * transferred to a web worker, so afterwards this buffer (and any others sharing the same
 * ArrayBuffer) will be empty. Buffers that are views of part of a larger ArrayBuffer are
 * copied instead, and left intact.
 *
 * The method returns an object containing the new decoded buffer and the
 * original encoded data (transferred back) in a new buffer.
 */
export async function decodeBody(encodedBuffer: Buffer, encodings: string[]) {
    if (!decodingRequired(encodedBuffer, encodings)) {
        // Shortcut to skip decoding when we know it's not required:
        return { encoded: encodedBuffer, decoded: encodedBuffer };
    }

    try {
        const { data } = toExactArrayBuffer(encodedBuffer);
        const result = await callApi<DecodeRequest, DecodeResponse>({
            type: 'decode',
            buffer: data,
            encodings
        }, [data]);

        return {
            encoded: Buffer.from(result.inputBuffer),
            decoded: Buffer.from(result.decodedBuffer)
        };
    } catch (e: any) {
        // In general, the worker should return the original encoded buffer to us, so we can
        // show it to the user to help them debug encoding issues:
        if (e.inputBuffer) {
            e.inputBuffer = Buffer.from(e.inputBuffer);
        }
        throw e;
    }
}

export async function encodeBody(decodedBuffer: Buffer, encodings: string[]) {
    if (
        encodings.length === 0 ||
        (encodings.length === 1 && encodings[0] === 'identity')
    ) {
        // Shortcut to skip encoding when we know it's not required
        return decodedBuffer;
    }

    // We only transfer copies: the caller keeps using the decoded buffer itself.
    const { data, isCopy } = toExactArrayBuffer(decodedBuffer);
    const result = await callApi<EncodeRequest, EncodeResponse>({
        type: 'encode',
        buffer: data,
        encodings: encodings as SUPPORTED_ENCODING[]
    }, isCopy ? [data] : []);

    return Buffer.from(result.encodedBuffer);
}

export async function testEncodingsAsync(decodedBuffer: Buffer) {
    return (await callApi<TestEncodingsRequest, TestEncodingsResponse>({
        type: 'test-encodings',
        decodedBuffer: decodedBuffer
    })).encodingSizes;
}

export async function buildApiMetadataAsync(
    spec: ApiSpec,
    baseUrlOverrides?: string[]
): Promise<ApiMetadata> {
    return (await callApi<BuildApiRequest, BuildApiResponse>({
        type: 'build-api',
        spec,
        baseUrlOverrides
    })).api;
}

export async function validatePKCS(buffer: ArrayBuffer, passphrase: string | undefined) {
    return (await callApi<ValidatePKCSRequest, ValidatePKCSResponse>({
        type: 'validate-pkcs12',
        buffer,
        passphrase
    })).result;
}

export async function parseCert(buffer: ArrayBuffer) {
    return (await callApi<ParseCertRequest, ParseCertResponse>({
        type: 'parse-cert',
        buffer
    })).result;
}

export async function formatBufferAsync(buffer: Buffer, format: WorkerFormatterKey, headers?: Headers) {
    // Copy exactly this buffer's bytes (it may be a view into a larger ArrayBuffer), and
    // transfer that copy, so it's not copied again or retained here.
    const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    return (await callApi<FormatRequest, FormatResponse>({
        type: 'format',
        buffer: data,
        format,
        headers,
    }, [data])).formatted;
}

export async function exportAsZip(args: {
    har: Har;
    formatIds: string[];
    includeHar: boolean;
    httpToolkitVersion: string;
}): Promise<ZipExportResponse> {
    return callApi<ZipExportRequest, ZipExportResponse>({
        type: 'zip-export',
        har: args.har,
        formatIds: args.formatIds,
        includeHar: args.includeHar,
        httpToolkitVersion: args.httpToolkitVersion
    });
}
