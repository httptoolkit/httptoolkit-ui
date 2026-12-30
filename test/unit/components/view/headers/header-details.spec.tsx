import * as React from 'react';
import * as ReactDOM from 'react-dom';
import { Provider } from 'mobx-react';

import { expect } from '../../../../test-setup';

import { RawHeaders } from '../../../../../src/types';
import { ThemeProvider, lightTheme } from '../../../../../src/styles';
import { HeaderDetails } from '../../../../../src/components/view/http/header-details';

describe('HeaderDetails copying', () => {

    let container: HTMLDivElement;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        window.getSelection()?.removeAllRanges();
        ReactDOM.unmountComponentAtNode(container);
        container.remove();
    });

    function renderHeaders(headers: RawHeaders) {
        ReactDOM.render(
            <Provider
                accountStore={{ user: { isPaidUser: () => false } }}
                uiStore={{ collapsibleSectionStates: {}, handleContextMenuEvent: () => {} }}
            >
                <ThemeProvider theme={lightTheme}>
                    <HeaderDetails
                        httpVersion='1.1'
                        headers={headers}
                        requestUrl={new URL('https://example.test/')}
                    />
                </ThemeProvider>
            </Provider>,
            container
        );
    }

    function selectRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
        const range = document.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(endNode, endOffset);

        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection;
    }

    function triggerCopy(target: Node): ClipboardEvent {
        const element = target.nodeType === Node.TEXT_NODE
            ? target.parentElement!
            : target as Element;

        const event = new ClipboardEvent('copy', {
            bubbles: true,
            cancelable: true,
            clipboardData: new DataTransfer()
        });
        element.dispatchEvent(event);
        return event;
    }

    function findTextNode(text: string): Text {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let current: Node | null;
        while ((current = walker.nextNode())) {
            if (current.textContent?.includes(text)) {
                return current as Text;
            }
        }
        throw new Error(`Could not find text node containing "${text}"`);
    }

    it('copies multiple headers without newlines between keys and values', () => {
        renderHeaders([
            ['Cache-Control', 'no-cache, no-store'],
            ['Connection', 'keep-alive'],
            ['Content-Type', 'application/json;charset=utf-8']
        ]);

        const startNode = findTextNode('Cache-Control');
        const endNode = findTextNode('application/json;charset=utf-8');
        selectRange(startNode, 0, endNode, endNode.length);

        const event = triggerCopy(startNode);
        expect(event.defaultPrevented).to.equal(true);
        expect(event.clipboardData!.getData('text/plain')).to.equal(
            'Cache-Control: no-cache, no-store\n' +
            'Connection: keep-alive\n' +
            'Content-Type: application/json;charset=utf-8'
        );
    });

    it('copies a single header across key and value on one line', () => {
        renderHeaders([
            ['Content-Type', 'application/json']
        ]);

        const startNode = findTextNode('Content-Type');
        const endNode = findTextNode('application/json');
        selectRange(startNode, 0, endNode, endNode.length);

        const event = triggerCopy(startNode);
        expect(event.defaultPrevented).to.equal(true);
        expect(event.clipboardData!.getData('text/plain')).to.equal(
            'Content-Type: application/json'
        );
    });

    it('preserves partial selections across keys, values, and multiple rows', () => {
        renderHeaders([
            ['Cache-Control', 'no-cache, no-store'],
            ['Connection', 'keep-alive'],
            ['Content-Type', 'application/json']
        ]);

        const startNode = findTextNode('no-cache, no-store');
        const endNode = findTextNode('Content-Type');
        selectRange(
            startNode,
            startNode.textContent!.indexOf('no-store'),
            endNode,
            'Content-'.length
        );

        const event = triggerCopy(startNode);
        expect(event.defaultPrevented).to.equal(true);
        expect(event.clipboardData!.getData('text/plain')).to.equal(
            'no-store\n' +
            'Connection: keep-alive\n' +
            'Content-'
        );
    });

    it('leaves native copy intact for selections within a single key or value', () => {
        renderHeaders([
            ['Connection', 'keep-alive']
        ]);

        const valueNode = findTextNode('keep-alive');
        selectRange(valueNode, 0, valueNode, valueNode.length);

        const event = triggerCopy(valueNode);
        expect(event.defaultPrevented).to.equal(false);
    });

    it('leaves native copy intact for selections only inside an expanded description', () => {
        renderHeaders([
            ['Connection', 'keep-alive']
        ]);

        const toggleButton = container.querySelector('button[aria-label="Show Connection header details"]') as HTMLButtonElement;
        toggleButton.click();

        const docsNode = findTextNode('Find out more');
        selectRange(docsNode, 0, docsNode, docsNode.length);

        const event = triggerCopy(docsNode);
        expect(event.defaultPrevented).to.equal(false);
    });

    it('copies expanded header descriptions cleanly when selected across headers', () => {
        renderHeaders([
            ['Connection', 'keep-alive'],
            ['Host', 'example.test']
        ]);

        const toggleButton = container.querySelector('button[aria-label="Show Connection header details"]') as HTMLButtonElement;
        toggleButton.click();

        const startNode = findTextNode('Connection');
        const endNode = findTextNode('example.test');
        selectRange(startNode, 0, endNode, endNode.length);

        const event = triggerCopy(startNode);
        expect(event.defaultPrevented).to.equal(true);

        const copied = event.clipboardData!.getData('text/plain');
        expect(copied).to.include('Connection: keep-alive\n');
        expect(copied).to.include('\nFind out more\nHost: example.test');
    });

    it('excludes the expand button text when copying a collapsed long header', () => {
        const longValue = 'a'.repeat(600);
        renderHeaders([
            ['X-Long-Header', longValue]
        ]);

        const startNode = findTextNode('X-Long-Header');
        const endNode = findTextNode('a'.repeat(100));
        selectRange(startNode, 0, endNode, endNode.length);

        const event = triggerCopy(startNode);
        expect(event.defaultPrevented).to.equal(true);
        expect(event.clipboardData!.getData('text/plain')).to.equal(
            `X-Long-Header: ${'a'.repeat(490)}`
        );
    });

});
