import * as React from 'react';
import * as ReactDOM from 'react-dom';
import { action, runInAction } from 'mobx';
import { observer } from 'mobx-react';

import { expect } from '../../../test-setup';

import { ThemeProvider, lightTheme } from '../../../../src/styles';
import { ToggleableRawHeaders } from '../../../../src/model/http/headers';
import { buildSentExchangeRequest, RequestInput } from '../../../../src/model/send/send-request-model';
import { SendRequestHeadersCard } from '../../../../src/components/send/send-request-headers-card';

const typeInto = (input: HTMLInputElement, value: string) => {
    // Set via the native setter, so React sees this as a real input change:
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
};

describe('Send request headers card', () => {

    let container: HTMLDivElement;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        ReactDOM.unmountComponentAtNode(container);
        container.remove();
    });

    const render = (input: RequestInput) => {
        const updateHeaders = action((headers: ToggleableRawHeaders) => { input.headers = headers; });
        const Card = observer(() =>
            <SendRequestHeadersCard
                ariaLabel='Request headers'
                collapsed={false}
                expanded={false}
                onExpandToggled={() => {}}
                headers={input.headers}
                updateHeaders={updateHeaders}
            />
        );

        ReactDOM.render(<ThemeProvider theme={lightTheme}><Card /></ThemeProvider>, container);
    };

    const toggle = (name: string) =>
        container.querySelector<HTMLInputElement>(`input[aria-label="Enable ${name}"]`)!;
    const inputWithValue = (value: string) =>
        [...container.querySelectorAll<HTMLInputElement>('input')].find(i => i.value === value)!;
    const sentHeaders = (input: RequestInput) =>
        buildSentExchangeRequest(input, { buffer: Buffer.from('') }).rawHeaders;

    it('excludes headers disabled & edited in the UI from the sent request', () => {
        const input = new RequestInput({
            method: 'GET',
            url: 'https://example.test/',
            headers: [['host', 'example.test']],
            requestContentType: 'text',
            rawBody: Buffer.from('')
        });
        render(input);

        const newKeyInput = container.querySelector<HTMLInputElement>('input[placeholder="Header name"]')!;
        newKeyInput.focus();
        typeInto(newKeyInput, 'x-a');
        expect(document.activeElement).to.equal(newKeyInput);

        toggle('x-a').click();
        typeInto(newKeyInput.nextElementSibling as HTMLInputElement, 'value');

        expect(toggle('x-a').checked).to.equal(false);
        expect(input.headers).to.deep.equal([['host', 'example.test'], ['x-a', 'value', { disabled: true }]]);
        expect(sentHeaders(input)).to.deep.equal([['host', 'example.test']]);
    });

    it('keeps automatic headers disabled as they are updated', async () => {
        const input = new RequestInput({
            method: 'POST',
            url: 'https://example.test/',
            headers: [['host', 'example.test'], ['content-length', '5']],
            requestContentType: 'text',
            rawBody: Buffer.from('hello')
        });
        await input.rawBody.encodingPromise;
        render(input);

        toggle('host').click();
        toggle('content-length').click();

        // Intermediate states where these headers would otherwise be removed:
        runInAction(() => { input.url = 'h'; });
        runInAction(() => { input.url = 'https://example2.test/'; });
        input.rawBody.updateDecodedBody(Buffer.from(''));
        await input.rawBody.encodingPromise;
        input.rawBody.updateDecodedBody(Buffer.from('goodbye'));
        await input.rawBody.encodingPromise;

        expect(input.headers).to.deep.equal([
            ['host', 'example2.test', { disabled: true }],
            ['content-length', '7', { disabled: true }]
        ]);
        expect(inputWithValue('example2.test')).to.not.equal(undefined);
        expect(toggle('host').checked).to.equal(false);
        expect(toggle('content-length').checked).to.equal(false);
        expect(sentHeaders(input)).to.deep.equal([]);
    });

});
