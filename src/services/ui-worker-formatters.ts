import {
    js as beautifyJs,
    html as beautifyHtml,
    css as beautifyCss
} from 'js-beautify/js/lib/beautifier';
import * as beautifyXml from 'xml-beautifier';

import { Headers } from '../types';
import {
    asBuffer,
    bufferToHex,
    bufferToHexLines,
    bufferToString,
    getReadableSize,
    HEX_BYTES_PER_LINE,
    stringToBuffer
} from '../util/buffer';
import { parseRawProtobuf, extractProtobufFromGrpc } from '../util/protobuf';
import { formatJson } from '../util/json';
import { formatEventStreamAsJson } from '../util/event-stream';

export type WorkerFormatterKey = keyof typeof WorkerFormatters;

export function formatBuffer(buffer: ArrayBuffer, format: WorkerFormatterKey, headers?: Headers): string {
    return WorkerFormatters[format](Buffer.from(buffer), headers);
}

const PROTOBUF_INDENT = '  ';

// We serialize manually instead of using JSON.stringify() to handle BigInts and
// buffers better. Does mean this isn't real JSON output, but doesn't matter.
const serializeProtobufValue = (value: unknown, indent: string, output: string[]) => {
    if (typeof value === 'bigint') {
        output.push(value.toString());
        return;
    }

    if (value instanceof Uint8Array) {
        const buffer = asBuffer(value);
        serializeProtobufValue({
            "Type": `Buffer (${getReadableSize(buffer)})`,
            "As string": bufferToString(buffer, 'detect-encoding'),
            "As hex": bufferToHex(buffer)
        }, indent, output);
        return;
    }

    if (Array.isArray(value)) {
        if (value.length === 0) {
            output.push('[]');
            return;
        }

        const innerIndent = indent + PROTOBUF_INDENT;
        output.push('[\n');
        value.forEach((item, i) => {
            if (i > 0) output.push(',\n');
            output.push(innerIndent);
            serializeProtobufValue(item, innerIndent, output);
        });
        output.push('\n', indent, ']');
        return;
    }

    if (typeof value === 'object' && value !== null) {
        const keys = Object.keys(value);
        if (keys.length === 0) {
            output.push('{}');
            return;
        }

        const innerIndent = indent + PROTOBUF_INDENT;
        output.push('{\n');
        keys.forEach((key, i) => {
            if (i > 0) output.push(',\n');
            output.push(innerIndent, JSON.stringify(key), ': ');
            serializeProtobufValue((value as Record<string, unknown>)[key], innerIndent, output);
        });
        output.push('\n', indent, '}');
        return;
    }

    output.push(JSON.stringify(value) ?? 'null');
};

const prettyProtobufView = (data: unknown) => {
    const output: string[] = [];
    serializeProtobufValue(data, '', output);
    return output.join('');
};

// A subset of all possible formatters (those allowed by body-formatting), which require
// non-trivial processing, and therefore need to be processed async.
const WorkerFormatters = {
    // Poor man's hex editor:
    raw: (content: Buffer) => {
        return bufferToHexLines(content, HEX_BYTES_PER_LINE);
    },
    base64: (content: Buffer) => {
        const b64 = content.toString('ascii');
        return bufferToString(stringToBuffer(b64, 'base64'));
    },
    markdown: (content: Buffer) => {
        return bufferToString(content);
    },
    yaml: (content: Buffer) => {
        return bufferToString(content);
    },
    html: (content: Buffer) => {
        return beautifyHtml(bufferToString(content), {
            indent_size: 2
        });
    },
    xml: (content: Buffer) => {
        return beautifyXml(bufferToString(content), '  ');
    },
    json: (content: Buffer) => {
        const asString = bufferToString(content);

        // Do simplify parse + stringify where possible for speed - it's up to 1000x faster.
        // We fall back to the relaxed formatJson() where that fails, which is slower but
        // always comes up with something reasonable - unless it's very large, in which
        // case we give up rather than hanging the UI:
        try {
            return JSON.stringify(JSON.parse(asString), null, 2);
        } catch (e) {
            if (content.byteLength <= 5_000_000) {
                return formatJson(asString, { formatRecords: false });
            } else {
                // Large non-parseable content - we fall back to the raw string
                return asString;
            }
        }
    },
    'json-records': (content: Buffer) => {
        const asString = bufferToString(content);
        return formatJson(asString, { formatRecords: true });
    },
    'event-stream': (content: Buffer) => {
        return formatEventStreamAsJson(bufferToString(content));
    },
    javascript: (content: Buffer) => {
        return beautifyJs(bufferToString(content), {
            indent_size: 2
        });
    },
    css: (content: Buffer) => {
        return beautifyCss(bufferToString(content), {
            indent_size: 2
        });
    },
    protobuf: (content: Buffer) => {
        const data = parseRawProtobuf(content);
        return prettyProtobufView(data);
    },
    'grpc-proto': (content: Buffer, headers?: Headers) => {
        const protobufMessages = extractProtobufFromGrpc(content, headers ?? {});

        const messages = protobufMessages.map((msg) => parseRawProtobuf(msg));

        return prettyProtobufView(messages.length === 1 ? messages[0] : messages);
    }
} as const;