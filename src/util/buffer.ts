import { MockttpSerializedBuffer } from '../types';

// In some places, we need a Buffer in theory, but we know for sure that it'll never
// be read, we just need to know its size (e.g. calculating compression stats).
// For those cases, it can be useful to *carefully* provide this fake buffer instead.
// Could actually allocate an empty buffer, but that's much more expensive if the
// buffer is large, and probably a waste.
export function fakeBuffer(byteLength: number): FakeBuffer {
    return { byteLength: byteLength };
}
export type FakeBuffer = { byteLength: number };

const encoder = new TextEncoder();

const strictDecoder = new TextDecoder('utf8', { fatal: true });
const laxDecoder = new TextDecoder('utf8', { fatal: false });
const utf16Decoder = new TextDecoder('utf-16le');

function decodeLatin1(input: Uint8Array): string {
    // Widen each byte to 16 bits, and parse as UTF16. This effectively gives us true round-trip
    // 1-1 latin1 encoding, which TextDecoder doesn't (it's actually windows-1252).
    // This assumes little endian (true everywhere we care about)
    return utf16Decoder.decode(new Uint16Array(input));
}

// Not a perfect or full check, but a quick test to see if the data in a buffer
// is valid UTF8 (so we should treat it as text) or not (so we should treat it as
// raw binary data). For viewing content as text we don't care (we just always show
// as UTF8) but for _editing_ binary data we need a lossless encoding, not utf8.
// (Monaco isn't perfectly lossless editing binary anyway, but we can try).
export function isProbablyUtf8(buffer: Uint8Array) {
    let dataToCheck: Uint8Array;
    if (buffer.byteLength > 1028) {
        // We want to trim the data to ~1KB, to avoid checking huge bodies in full.
        // Unfortunately, for UTF-8 this isn't safe: if a multibyte char crosses the
        // line when we cut the string, our slice of valid UTF-8 will be invalid.
        // To handle this, we find the first non-continuation byte after 1024, and
        // decode everything up to that point.

        const lastUtf8IndexBefore1024 = buffer
            .subarray(1024, 1028) // 4 bytes should be enough - max length of UTF8 char
            .findIndex((byte) =>
                (byte & 0xC0) != 0x80 // 0x80 === 0b10... => continuation byte
            );

        // If there's no non-continuation byte, it's definitely not UTF-8
        if (lastUtf8IndexBefore1024 === -1) return false;
        const cleanEndOfUtf8Data = 1024 + lastUtf8IndexBefore1024;

        dataToCheck = buffer.subarray(0, cleanEndOfUtf8Data);
    } else {
        dataToCheck = buffer;
    }

    try {
        // Fully decode our maybe-UTF8 chunk, and see if it's valid throughout:
        strictDecoder.decode(dataToCheck);
        return true; // Decoded OK, probably safe
    } catch (e) {
        return false; // Decoding failed, definitely not valid UTF8
    }
}

// Native base64 support is new (2025) so may be unavailable, in which case we fall back to the
// Buffer polyfill, which is much slower. Not yet in our TS libs, so typed here:
const NativeBase64Uint8Array = Uint8Array as typeof Uint8Array & {
    fromBase64?: (input: string) => Uint8Array
};
type NativeBase64Uint8Array = Uint8Array & { toBase64?: () => string };

const asBufferView = (input: Uint8Array) =>
    Buffer.from(input.buffer, input.byteOffset, input.byteLength);

export function stringToBuffer(input: string, encoding: 'utf8' | 'binary' | 'base64' = 'utf8') {
    if (encoding === 'utf8') {
        return asBufferView(encoder.encode(input)); // Much faster than Buffer.from(input, 'utf8')
    } else if (encoding === 'binary') {
        // Keeps the low byte of each char, like Buffer, but much faster than Buffer's polyfill:
        const bytes = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) bytes[i] = input.charCodeAt(i);
        return asBufferView(bytes);
    } else if (encoding === 'base64') {
        if (NativeBase64Uint8Array.fromBase64) {
            try {
                return asBufferView(NativeBase64Uint8Array.fromBase64(input));
            } catch (e) {
                // Native decoding is strict, so we fall back to Buffer for lenient decoding of
                // other formats (URL-safe base64, stray characters, etc).
            }
        }
        return Buffer.from(input, 'base64');
    } else {
        throw new Error(`Cannot decode string from unrecognized encoding: ${encoding}`);
    }
}

export function bufferToString(
    input: Buffer,
    encoding: 'utf8' | 'binary' | 'base64' | 'detect-encoding' = 'utf8'
): string {
    if (encoding === 'detect-encoding') {
        return isProbablyUtf8(input)
            ? bufferToString(input, 'utf8')
            : bufferToString(input, 'binary');
    } else if (encoding === 'utf8') {
        return laxDecoder.decode(input); // Much faster than buffer.toString('utf8')
    } else if (encoding === 'binary') {
        return decodeLatin1(input);
    } else if (encoding === 'base64') {
        const nativeInput = input as NativeBase64Uint8Array;
        return nativeInput.toBase64
            ? nativeInput.toBase64()
            : input.toString('base64');
    } else {
        throw new Error(`Cannot convert buffer to unrecognized encoding: ${encoding}`);
    }
}

export function isSerializedBuffer(obj: any): obj is MockttpSerializedBuffer {
    return obj && obj.type === 'Buffer' && !!obj.data;
}

export function asBuffer(data: string | Buffer | Uint8Array | MockttpSerializedBuffer | undefined): Buffer {
    if (!data) {
        return Buffer.from([]);
    } else if (Buffer.isBuffer(data)) {
        return data;
    } else if (typeof data === 'string') {
        return stringToBuffer(data);
    } else if (isSerializedBuffer(data)) {
        return Buffer.from(data.data);
    } else {
        // Extract internal data from uint8array (arrayview):
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
}

// Get the length of the given data in bytes, not characters.
// If that's a buffer, the length is used raw, but if it's a string
// it returns the length when encoded as UTF8.
export function byteLength(input: string | Buffer | MockttpSerializedBuffer | Uint8Array | undefined) {
    if (!input) {
        return 0;
    } else if (typeof input === 'string') {
        return new Blob([input]).size;
    } else if (isSerializedBuffer(input)) {
        return input.data.length;
    } else {
        return input.length;
    }
}

// We sometimes do hex encoding of large buffers, so we need it to be quick! We handle that by
// precalculating hex pairs, so we can do it in a simple for loop + join. This is nearly 5x
// faster than just toString('hex') (before thinking about splitting & spaces) or map(toString(16)).
const HEX_LOOKUP = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0').toUpperCase()
);

export function bufferToHex(input: Buffer) {
    const hexPairs = new Array(input.length);
    for (let i = 0; i < input.length; i++) {
        hexPairs[i] = HEX_LOOKUP[input[i]];
    }
    return hexPairs.join(' ');
}

export const HEX_BYTES_PER_LINE = 16;

export function bufferToHexLines(input: Buffer, bytesPerLine: number) {
    const lines = new Array(Math.ceil(input.length / bytesPerLine));
    const linePairs = new Array(bytesPerLine);
    for (let line = 0; line < lines.length; line++) {
        const start = line * bytesPerLine;
        const end = Math.min(start + bytesPerLine, input.length);
        linePairs.length = end - start;
        for (let i = start; i < end; i++) {
            linePairs[i - start] = HEX_LOOKUP[input[i]];
        }
        lines[line] = linePairs.join(' ');
    }
    return lines.join('\n');
}

export function getReadableSize(input: number | Buffer | string, siUnits = true) {
    const bytes = Buffer.isBuffer(input)
            ? input.byteLength
        : typeof input === 'string'
            ? input.length
        : input;

    let thresh = siUnits ? 1000 : 1024;

    let units = siUnits
        ? ['bytes', 'kB','MB','GB','TB','PB','EB','ZB','YB']
        : ['bytes', 'KiB','MiB','GiB','TiB','PiB','EiB','ZiB','YiB'];

    let unitIndex = bytes === 0 ? 0 :
        Math.floor(Math.log(bytes) / Math.log(thresh));

    let unitName = bytes === 1 ? 'byte' : units[unitIndex];

    return (bytes / Math.pow(thresh, unitIndex)).toFixed(1).replace(/\.0$/, '') + ' ' + unitName;
}