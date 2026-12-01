import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as portals from 'react-reverse-portal';

import { expect } from '../../../test-setup';

import { Headers } from '../../../../src/types';
import { ThemeProvider, lightTheme } from '../../../../src/styles';
import { delay } from '../../../../src/util/promise';
import { ObservableCache } from '../../../../src/model/observable-cache';
import { Formatters, EditorFormatter } from '../../../../src/model/events/body-formatting';
import {
    ContentViewer,
    MAX_BRACKET_MATCHING_SIZE,
    MAX_CACHED_FORMAT_INPUT_SIZE,
    MAX_RECENT_LARGE_RENDERINGS
} from '../../../../src/components/editor/content-viewer';
import { SelfSizedEditor } from '../../../../src/components/editor/base-editor';

const jsonOfSize = (size: number) => {
    const prefix = '{"data":"';
    const suffix = '"}';
    return Buffer.from(prefix + 'a'.repeat(size - prefix.length - suffix.length) + suffix);
};

describe('ContentViewer', function () {
    this.timeout(10000);

    const jsonFormatter = Formatters.json as EditorFormatter;
    const originalRender = jsonFormatter.render;

    let container: HTMLDivElement;
    let editorNode: portals.HtmlPortalNode<typeof SelfSizedEditor>;
    let renderCalls: number;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        editorNode = portals.createHtmlPortalNode<typeof SelfSizedEditor>();

        renderCalls = 0;
        jsonFormatter.render = (content, headers) => {
            renderCalls += 1;
            return originalRender(content, headers);
        };
    });

    afterEach(() => {
        jsonFormatter.render = originalRender;
        ReactDOM.unmountComponentAtNode(container);
        container.remove();
    });

    // Resolves once the content has been fully formatted & rendered
    function renderViewer(content: Buffer, cache: ObservableCache, headers: Headers = {}) {
        return new Promise<void>((resolve) => {
            ReactDOM.render(
                <ThemeProvider theme={lightTheme}>
                    <div>
                        <ContentViewer
                            contentId='test-content'
                            editorNode={editorNode}
                            contentType='json'
                            expanded={false}
                            headers={headers}
                            cache={cache}
                            onContentRendered={resolve}
                        >
                            { content }
                        </ContentViewer>
                    </div>
                </ThemeProvider>,
                container
            );
        });
    }

    it('should cache the formatted output for small content', async () => {
        const cache = new ObservableCache();
        const content = jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE);

        await renderViewer(content, cache);
        expect(cache.has(jsonFormatter.cacheKey)).to.equal(true);
        expect(renderCalls).to.equal(1);

        ReactDOM.unmountComponentAtNode(container);
        await renderViewer(content, cache);
        expect(renderCalls).to.equal(1);
    });

    it('should not cache the formatted output for large content', async () => {
        const cache = new ObservableCache();
        await renderViewer(jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1), cache);

        expect(cache.has(jsonFormatter.cacheKey)).to.equal(false);
        expect(renderCalls).to.equal(1);
    });

    it('should reuse recent formatted output for large content', async () => {
        const cache = new ObservableCache();
        const content = jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1);

        await renderViewer(content, cache);
        for (let i = 0; i < MAX_RECENT_LARGE_RENDERINGS - 1; i++) {
            ReactDOM.unmountComponentAtNode(container);
            await renderViewer(jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1), new ObservableCache());
        }
        ReactDOM.unmountComponentAtNode(container);
        await renderViewer(content, cache);

        expect(renderCalls).to.equal(MAX_RECENT_LARGE_RENDERINGS);
    });

    it('should reformat large content once it is no longer recent', async () => {
        const cache = new ObservableCache();
        const content = jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1);

        await renderViewer(content, cache);
        for (let i = 0; i < MAX_RECENT_LARGE_RENDERINGS; i++) {
            ReactDOM.unmountComponentAtNode(container);
            await renderViewer(jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1), new ObservableCache());
        }
        ReactDOM.unmountComponentAtNode(container);
        await renderViewer(content, cache);

        expect(renderCalls).to.equal(MAX_RECENT_LARGE_RENDERINGS + 2);
    });

    it('should enable bracket matching for normal content', async () => {
        await renderViewer(jsonOfSize(1000), new ObservableCache());

        const props = editorNode.getInitialPortalProps() as { options: { matchBrackets?: string } };
        expect(props.options.matchBrackets).to.equal(undefined);
    });

    it('should disable bracket matching for very large content', async () => {
        await renderViewer(jsonOfSize(MAX_BRACKET_MATCHING_SIZE + 1), new ObservableCache());

        const props = editorNode.getInitialPortalProps() as { options: { matchBrackets?: string } };
        expect(props.options.matchBrackets).to.equal('never');
    });

    it('should not reformat large content whilst it remains shown', async () => {
        const cache = new ObservableCache();
        const content = jsonOfSize(MAX_CACHED_FORMAT_INPUT_SIZE + 1);

        await renderViewer(content, cache, { 'content-type': 'application/json' });

        // Rerender, with equivalent props:
        renderViewer(content, cache, { 'content-type': 'application/json' });
        await delay(100);

        expect(renderCalls).to.equal(1);
    });

});
