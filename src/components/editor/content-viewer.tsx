import * as React from 'react';
import * as _ from 'lodash';
import { reaction, computed, comparer } from 'mobx';
import { observer, disposeOnUnmount } from 'mobx-react';
import { SchemaObject } from 'openapi3-ts';
import * as portals from 'react-reverse-portal';

import { Headers } from '../../types';
import { styled } from '../../styles';
import { ObservablePromise, isObservablePromise } from '../../util/observable';
import { asError, unreachableCheck } from '../../util/error';
import { stringToBuffer } from '../../util/buffer';
import { getHeaderValue } from '../../model/http/headers';

import { ViewableContentType } from '../../model/events/content-types';
import { Formatters, isEditorFormatter } from '../../model/events/body-formatting';
import { ObservableCache } from '../../model/observable-cache';

import { ContainerSizedEditor, SelfSizedEditor } from './base-editor';
import { LoadingCardContent } from '../common/loading-card';
import { WarningIcon } from '../../icons';
import { ContentMonoValue } from '../common/text-content';

type Rendering = string | ObservablePromise<string>;

// This is expensive (and rarely relevant) on very large responses:
export const MAX_BRACKET_MATCHING_SIZE = 5_000_000;

// Formatted output is cached persistently with each message. For large messages, we skip
// that, using a small LRU cache instead and reformatting if required.
export const MAX_CACHED_FORMAT_INPUT_SIZE = 1_000_000;

// Normally, formatted content is cached persistently, linked to the exchange. We avoid this for
// large messages: instead, we keep a single tiny cache here just to support quick forward/back
// workflows, but everything else is simply dropped & reformatted when required.
export const MAX_RECENT_LARGE_RENDERINGS = 5;
const recentLargeRenderings: Array<{
    cache: ObservableCache,
    cacheKey: symbol,
    rendering: Rendering
}> = [];

function getRecentLargeRendering(
    cache: ObservableCache,
    cacheKey: symbol,
    render: () => Rendering
): Rendering {
    const index = recentLargeRenderings.findIndex((entry) =>
        entry.cache === cache && entry.cacheKey === cacheKey
    );
    const entry = index !== -1
        ? recentLargeRenderings.splice(index, 1)[0]
        : { cache, cacheKey, rendering: render() };

    recentLargeRenderings.push(entry);
    if (recentLargeRenderings.length > MAX_RECENT_LARGE_RENDERINGS) {
        recentLargeRenderings.shift();
    }
    return entry.rendering;
}

interface ContentViewerProps {
    children: Buffer | string;
    schema?: SchemaObject;
    expanded: boolean;
    maxHeight?: string;
    headers?: Headers;
    contentType: ViewableContentType;
    editorNode: portals.HtmlPortalNode<typeof SelfSizedEditor | typeof ContainerSizedEditor>;
    cache: ObservableCache;

    // See BaseEditor.props.contentid
    contentId: string | null;

    // Called after content was successfully rendered into the editor. This may be immediate and uninteresting in
    // simple cases, or it may take longer if the content is large with a complex format (1MB of formatted JSON).
    onContentRendered?: () => void;
}

const ScrollableContentContainer = styled.div<{
    expanded: boolean
}>`
    overflow-y: auto;
    max-height: ${p => p.expanded
        ? '100%'
        : '560px' // Same as editor container
    }
`;

const CenteredContentViewerContainer = styled.div<{
    expanded: boolean
}>`
    display: flex;
    justify-content: center;

    ${p => p.expanded
        ? `
            position: absolute;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            align-items: stretch;
        `
        : `
            height: 100%;
            align-items: center;
        `
    }
`;

const RendererErrorContainer = styled.div`
    padding: 10px;

    font-size: ${p => p.theme.textSize};
    color: ${p => p.theme.mainColor};
    background-color: ${p => p.theme.warningBackground};

    svg {
        margin-left: 0;
    }
`;

const RendererErrorMessage = styled(ContentMonoValue)`
    padding: 0;
    margin: 10px 0 0;
`;

const RendererError = (props: {
    error: Error,
    contentType: string
}) => <RendererErrorContainer>
    <p>
        <WarningIcon />
        Failed to render {props.contentType} content due to:
    </p>
    <RendererErrorMessage>
        { props.error.toString() }
    </RendererErrorMessage>
</RendererErrorContainer>

@observer
export class ContentViewer extends React.Component<ContentViewerProps> {

    constructor(props: ContentViewerProps) {
        super(props);

        // Every time the rendered content changes, as long as it's not a 'loading' promise,
        // we fire a callback to notify that the content has been rendered.
        disposeOnUnmount(this, reaction(() => {
            try {
                return this.renderedContent;
            } catch (e) {}
        }, (newValue) => {
            if (newValue && !isObservablePromise(newValue)) {
                requestAnimationFrame(() => {
                    this.props.onContentRendered?.();
                });
            }
        }, { fireImmediately: true }));
    }

    @computed
    private get formatter() {
        return Formatters[this.props.contentType] || Formatters.text!;
    }

    @computed
    private get contentBuffer() {
        return _.isString(this.props.children)
            ? stringToBuffer(this.props.children)
            : this.props.children;
    }

    // Rendered output for large content, held whilst it's being observed (i.e. shown), but
    // otherwise only kept briefly in the recent renderings, not in the message cache.
    @computed
    private get largeRendering() {
        const formatter = this.formatter;
        if (!isEditorFormatter(formatter)) return;
        return getRecentLargeRendering(this.props.cache, formatter.cacheKey, () =>
            formatter.render(this.contentBuffer, this.props.headers)
        );
    }

    // Returns a string, if the rendered content is immediately available or has previously been generated
    // and cached. Returns an observable promise if rendering is still in progress.
    @computed
    private get renderedContent() {
        if (!isEditorFormatter(this.formatter)) return;

        let renderingContent: string | ObservablePromise<string>;
        if (this.contentBuffer.byteLength > MAX_CACHED_FORMAT_INPUT_SIZE) {
            renderingContent = this.largeRendering!;
        } else {
            const { cache } = this.props;
            const cacheKey = this.formatter.cacheKey;

            if (cache.has(cacheKey)) {
                renderingContent = cache.get(cacheKey) as ObservablePromise<string> | string;
            } else {
                renderingContent = this.formatter.render(this.contentBuffer, this.props.headers);
                cache.set(cacheKey, renderingContent);
            }
        }

        if (typeof renderingContent === 'string') {
            return renderingContent;
        } else {
            if (renderingContent.state === 'fulfilled') {
                return renderingContent.value as string;
            } else if (renderingContent.state === 'rejected') {
                throw renderingContent.value;
            } else {
                return renderingContent;
            }
        }
    }

    // Compared structurally, so the editor only sees a new options object when the options change
    @computed({ equals: comparer.structural })
    private get editorOptions() {
        const isHex = isEditorFormatter(this.formatter) && this.formatter.language === 'hex';
        const content = this.renderedContent;
        const isLarge = typeof content === 'string' && content.length > MAX_BRACKET_MATCHING_SIZE;

        return {
            readOnly: true,
            // Hex has fixed-width rows, which wrapping would break up in narrow editors:
            ...(isHex ? { wordWrap: 'off' as const } : {}),
            ...(isLarge ? { matchBrackets: 'never' as const } : {})
        };
    }

    render() {
        if (isEditorFormatter(this.formatter)) {
            try {
                const content = this.renderedContent;
                if (isObservablePromise<string>(content)) {
                    return <LoadingCardContent height='500px' />;
                } else {
                    return <portals.OutPortal<typeof SelfSizedEditor>
                        contentId={this.props.contentId}
                        node={this.props.editorNode}
                        options={this.editorOptions}
                        language={this.formatter.language}
                        value={content!}
                        schema={this.props.schema}
                        expanded={this.props.expanded}
                        maxHeight={this.props.maxHeight}
                    />;
                }
            } catch (e) {
                return <RendererError
                    contentType={this.props.contentType}
                    error={asError(e)}
                />;
            }
        } else {
            const formatterConfig = this.formatter;

            // Formatter components should all be either scrollable (top aligned, extending
            // downwards, scrolling if there's no space) or centered (in the middle, scaling
            // down to match if the container is ever smaller than the content size):
            const FormatterContainer = formatterConfig.layout === 'scrollable'
                    ? ScrollableContentContainer
                : formatterConfig.layout === 'centered'
                    ? CenteredContentViewerContainer
                : unreachableCheck(formatterConfig.layout);

            return <FormatterContainer expanded={this.props.expanded}>
                <formatterConfig.Component
                    content={this.contentBuffer}
                    rawContentType={getHeaderValue(this.props.headers, 'content-type')}
                />
            </FormatterContainer>;
        }
    }
}
