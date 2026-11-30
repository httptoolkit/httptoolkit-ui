import { Headers } from '../../types';
import { styled } from '../../styles';

import { ViewableContentType } from '../events/content-types';
import { ObservablePromise, observablePromise } from '../../util/observable';
import { bufferToString, bufferToHexLines, HEX_BYTES_PER_LINE } from '../../util/buffer';

import type { WorkerFormatterKey } from '../../services/ui-worker-formatters';
import { formatBufferAsync } from '../../services/ui-worker-api';
import { ReadOnlyParams } from '../../components/common/editable-params';
import { ImageViewer } from '../../components/editor/image-viewer';
import { ExifBanner, ExifTags, parseImageExif } from '../../components/editor/exif-banner';
import { formatJson } from '../../util/json';
import { formatEventStreamAsJson } from '../../util/event-stream';

export interface EditorFormatter {
    language: string;
    cacheKey: symbol;
    isEditApplicable: boolean; // Can you apply this manually during editing to format an input?
    render(content: Buffer, headers?: Headers): string | ObservablePromise<string>;
}

type FormatComponentProps = {
    content: Buffer;
    rawContentType: string | undefined;
};

type FormatComponent = React.ComponentType<FormatComponentProps>;

type FormatComponentConfig = {
    layout: 'scrollable' | 'centered';
    Component: FormatComponent;
};

// Optional per-formatter metadata banner. Renders above the body editor at the
// card level (sibling of EditorCardContent), for read-only views only.
export interface FormatterMetadata<T> {
    cacheKey: symbol;
    extract: (content: Buffer, headers?: Headers) => Promise<T | undefined>;
    Component: React.ComponentType<{
        metadata: T,
        direction?: 'left' | 'right'
    }>;
}

type Formatter = (EditorFormatter | FormatComponentConfig) & {
    metadata?: FormatterMetadata<any>;
};

export function isEditorFormatter(input: any): input is EditorFormatter {
    return !!input.language;
}

const buildAsyncRenderer = (formatKey: WorkerFormatterKey) =>
    (input: Buffer, headers?: Headers) => observablePromise(
        formatBufferAsync(input, formatKey, headers)
    );

// Formatting large JSON can be expensive in memory. We match our limit to Monaco's large file
// threshold. Below this unformatted JSON is often a single line which also has rendering
// problems in Monaco anyway.
export const MAX_JSON_FORMAT_SIZE = 20 * 1024 * 1024;

// Hex is shown in lines of 16 bytes, and Monaco stops syntax highlighting entirely above
// 300k lines, so this limit keeps all hex highlighted.
export const MAX_HEX_FORMAT_SIZE = 4 * 1024 * 1024;

export const Formatters: { [key in ViewableContentType]: Formatter } = {
    raw: {
        language: 'hex',
        cacheKey: Symbol('raw'),
        isEditApplicable: false,
        render: (input: Buffer, headers?: Headers) => {
            // Nobody should manually dig through more than this in hex, and the full content
            // is available by downloading the whole body.
            const truncated = input.byteLength > MAX_HEX_FORMAT_SIZE;
            const content = truncated ? input.subarray(0, MAX_HEX_FORMAT_SIZE) : input;
            const truncationMarker = truncated
                ? `\n[-- Truncated to ${MAX_HEX_FORMAT_SIZE / 1024 / 1024}MB --]`
                : '';

            if (content.byteLength < 2_000) {
                try {
                    // For short-ish inputs, we return synchronously - conveniently this avoids
                    // showing the loading spinner that churns the layout in short content cases.
                    return bufferToHexLines(content, HEX_BYTES_PER_LINE) + truncationMarker;
                } catch (e) {
                    return observablePromise(Promise.reject(e));
                }
            } else {
                return observablePromise(
                    formatBufferAsync(content, 'raw', headers)
                        .then((hex) => hex + truncationMarker)
                );
            }
        }
    },
    text: {
        language: 'text',
        cacheKey: Symbol('text'),
        isEditApplicable: false,
        render: (input: Buffer) => {
            return bufferToString(input);
        }
    },
    base64: {
        language: 'text',
        cacheKey: Symbol('base64'),
        isEditApplicable: false,
        render: buildAsyncRenderer('base64')
    },
    markdown: {
        language: 'markdown',
        cacheKey: Symbol('markdown'),
        isEditApplicable: false,
        render: buildAsyncRenderer('markdown')
    },
    yaml: {
        language: 'yaml',
        cacheKey: Symbol('yaml'),
        isEditApplicable: false,
        render: buildAsyncRenderer('yaml')
    },
    html: {
        language: 'html',
        cacheKey: Symbol('html'),
        isEditApplicable: true,
        render: buildAsyncRenderer('html')
    },
    xml: {
        language: 'xml',
        cacheKey: Symbol('xml'),
        isEditApplicable: true,
        render: buildAsyncRenderer('xml')
    },
    json: {
        language: 'json',
        cacheKey: Symbol('json'),
        isEditApplicable: true,
        render: (input: Buffer, headers?: Headers) => {
            if (input.byteLength < 10_000) {
                const inputAsString = bufferToString(input);
                return formatJson(inputAsString, { formatRecords: false });
            } else if (input.byteLength > MAX_JSON_FORMAT_SIZE) {
                return bufferToString(input);
            } else {
                return observablePromise(
                    formatBufferAsync(input, 'json', headers)
                );
            }
        }
    },
    'json-records': {
        language: 'json-records',
        cacheKey: Symbol('json-records'),
        isEditApplicable: false,
        render: (input: Buffer, headers?: Headers) => {
            if (input.byteLength < 10_000) {
                const inputAsString = bufferToString(input);
                return formatJson(inputAsString, { formatRecords: true });
            } else if (input.byteLength > MAX_JSON_FORMAT_SIZE) {
                return bufferToString(input);
            } else {
                return observablePromise(
                    formatBufferAsync(input, 'json-records', headers)
                );
            }
        }
    },
    'event-stream': {
        language: 'json',
        cacheKey: Symbol('event-stream'),
        isEditApplicable: false,
        render: (input: Buffer, headers?: Headers) => {
            if (input.byteLength < 10_000) {
                return formatEventStreamAsJson(bufferToString(input));
            } else {
                return observablePromise(
                    formatBufferAsync(input, 'event-stream', headers)
                );
            }
        }
    },
    javascript: {
        language: 'javascript',
        cacheKey: Symbol('javascript'),
        isEditApplicable: true,
        render: buildAsyncRenderer('javascript')
    },
    css: {
        language: 'css',
        cacheKey: Symbol('css'),
        isEditApplicable: true,
        render: buildAsyncRenderer('css')
    },
    protobuf: {
        language: 'protobuf',
        cacheKey: Symbol('protobuf'),
        isEditApplicable: false,
        render: buildAsyncRenderer('protobuf')
    },
    'grpc-proto': {
        language: 'protobuf',
        cacheKey: Symbol('grpc-proto'),
        isEditApplicable: false,
        render: buildAsyncRenderer('grpc-proto')
    },
    'url-encoded': {
        layout: 'scrollable',
        Component: styled(ReadOnlyParams).attrs((p: FormatComponentProps) => ({
            content: bufferToString(p.content)
        }))`
            padding: 5px;
        ` as FormatComponent
    },
    image: {
        layout: 'centered',
        Component: ImageViewer,
        metadata: {
            cacheKey: Symbol('image-exif'),
            extract: parseImageExif,
            Component: ExifBanner
        } satisfies FormatterMetadata<ExifTags>
    }
};
