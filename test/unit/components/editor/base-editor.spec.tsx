import * as React from 'react';
import * as ReactDOM from 'react-dom';
import { Provider } from 'mobx-react';
import * as portals from 'react-reverse-portal';

import { expect } from '../../../test-setup';

import { ThemeProvider, lightTheme } from '../../../../src/styles';
import { delay } from '../../../../src/util/promise';
import { SelfSizedEditor } from '../../../../src/components/editor/base-editor';
import { monacoLoadingPromise } from '../../../../src/components/editor/monaco';

import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
// Provided by the Monaco webpack plugin in the real app, but not in unit tests:
import 'monaco-editor/esm/vs/language/json/monaco.contribution';

const uiStore = { theme: lightTheme };

type EditorTestProps = {
    value?: string,
    contentId: string | null,
    language?: string,
    readOnly?: boolean,
    onChange?: (value: string) => void
};

describe('Editor', function () {
    this.timeout(20000);

    let container: HTMLDivElement;

    before(async () => {
        await monacoLoadingPromise;
    });

    beforeEach(() => {
        container = document.createElement('div');
        container.style.width = '600px';
        document.body.appendChild(container);
    });

    afterEach(() => {
        ReactDOM.unmountComponentAtNode(container);
        container.remove();
    });

    function renderEditor(props: EditorTestProps) {
        ReactDOM.render(
            <Provider uiStore={uiStore}>
                <ThemeProvider theme={lightTheme}>
                    <div>
                        <SelfSizedEditor
                            contentId={props.contentId}
                            value={props.value}
                            onChange={props.onChange}
                            language={props.language ?? 'text'}
                            options={props.readOnly ? { readOnly: true } : {}}
                        />
                    </div>
                </ThemeProvider>
            </Provider>,
            container
        );
    }

    const languageOf = (model: monaco.editor.ITextModel) => model.getModeId();

    const getModelFor = (value: string) =>
        monaco.editor.getModels().filter(m => !m.isDisposed() && m.getValue() === value);

    it('should show the initial value', () => {
        renderEditor({ contentId: 'a', value: 'initial content' });
        expect(getModelFor('initial content').length).to.equal(1);
    });

    it('should apply editable changes to the same content as undoable edits', () => {
        renderEditor({ contentId: 'a', value: 'original' });
        const [model] = getModelFor('original');

        renderEditor({ contentId: 'a', value: 'formatted' });

        expect(model.isDisposed()).to.equal(false);
        expect(model.getValue()).to.equal('formatted');
        expect(model.canUndo()).to.equal(true);
    });

    it('should report user edits, without reapplying them when passed back as the value', async () => {
        const changes: string[] = [];
        const onChange = (value: string) => {
            changes.push(value);
            // Pass back an equal but non-identical string, as the Send page does
            renderEditor({ contentId: 'a', value: (' ' + value).slice(1), onChange });
        };
        renderEditor({ contentId: 'a', value: 'hello', onChange });
        const [model] = getModelFor('hello');

        model.applyEdits([{ range: model.getFullModelRange(), text: 'hello world' }]);
        await delay(10);

        expect(changes).to.deep.equal(['hello world']);
        expect(model.isDisposed()).to.equal(false);
        expect(model.getValue()).to.equal('hello world');
    });

    it('should replace the model for each new read-only value', () => {
        renderEditor({ contentId: 'a', value: 'first body', readOnly: true });
        const [firstModel] = getModelFor('first body');

        renderEditor({ contentId: 'a', value: 'second body', readOnly: true });
        const [secondModel] = getModelFor('second body');

        expect(firstModel.isDisposed()).to.equal(true);
        expect(secondModel).not.to.equal(firstModel);
        expect(secondModel.canUndo()).to.equal(false);

        renderEditor({ contentId: 'b', value: 'third body', readOnly: true });
        expect(secondModel.isDisposed()).to.equal(true);
        expect(getModelFor('third body').length).to.equal(1);
    });

    it('should replace the model when editable content changes id', () => {
        renderEditor({ contentId: 'a', value: 'doc a' });
        const [modelA] = getModelFor('doc a');

        renderEditor({ contentId: 'b', value: 'doc b' });
        const [modelB] = getModelFor('doc b');

        expect(modelA.isDisposed()).to.equal(true);
        expect(modelB.canUndo()).to.equal(false);
    });

    it('should keep the same editor when toggling read-only', () => {
        renderEditor({ contentId: 'a', value: 'content', readOnly: true });
        const editorElement = container.querySelector('.react-monaco-editor-container');
        const [model] = getModelFor('content');

        renderEditor({ contentId: 'a', value: 'content' });
        renderEditor({ contentId: 'a', value: 'content', readOnly: true });

        expect(container.querySelector('.react-monaco-editor-container')).to.equal(editorElement);
        expect(model.isDisposed()).to.equal(false);
    });

    function renderPortal(
        node: portals.HtmlPortalNode<typeof SelfSizedEditor>,
        attached: boolean,
        value: string,
        readOnly: boolean
    ) {
        ReactDOM.render(
            <Provider uiStore={uiStore}>
                <ThemeProvider theme={lightTheme}>
                    <div>
                        <portals.InPortal node={node}>
                            <SelfSizedEditor contentId={null} />
                        </portals.InPortal>
                        { attached && <portals.OutPortal<typeof SelfSizedEditor>
                            node={node}
                            contentId='request'
                            language='text'
                            value={value}
                            options={readOnly ? { readOnly: true } : {}}
                        /> }
                    </div>
                </ThemeProvider>
            </Provider>,
            container
        );
    }

    it('should drop read-only content whilst its portal is detached', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const render = (attached: boolean) => renderPortal(node, attached, 'read-only body', true);

        render(true);
        const editorElement = container.querySelector('.react-monaco-editor-container');
        const [model] = getModelFor('read-only body');

        render(false);
        expect(model.isDisposed()).to.equal(true);
        expect(getModelFor('read-only body').length).to.equal(0);

        render(true);
        expect(getModelFor('read-only body').length).to.equal(1);
        expect(container.querySelector('.react-monaco-editor-container')).to.equal(editorElement);
    });

    function renderCapturingEditor(render: () => void) {
        let editor: monaco.editor.ICodeEditor | undefined;
        const subscription = monaco.editor.onDidCreateEditor((e) => { editor = e; });
        try {
            render();
        } finally {
            subscription.dispose();
        }
        return editor!;
    }

    it('should not lay out whilst its portal is detached', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const editor = renderCapturingEditor(() =>
            renderPortal(node, true, 'some content', true)
        );
        const attachedWidth = editor.getLayoutInfo().width;

        renderPortal(node, false, 'some content', true);

        expect(attachedWidth).to.be.greaterThan(100);
        expect(editor.getLayoutInfo().width).to.equal(attachedWidth);
    });

    it('should lay out before showing new content, if resized whilst detached', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const editor = renderCapturingEditor(() =>
            renderPortal(node, true, 'first content', true)
        );
        const originalWidth = editor.getLayoutInfo().width;
        renderPortal(node, false, 'first content', true);
        container.style.width = '400px';

        let widthWhenShown: number | undefined;
        const subscription = editor.onDidChangeModel(() => {
            widthWhenShown = editor.getLayoutInfo().width;
        });
        try {
            renderPortal(node, true, 'second content', true);
        } finally {
            subscription.dispose();
        }

        expect(editor.getLayoutInfo().width).to.be.lessThan(originalWidth);
        expect(widthWhenShown).to.equal(editor.getLayoutInfo().width);
    });

    it('should become editable when switched from read-only content to editable content', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const editor = renderCapturingEditor(() =>
            renderPortal(node, true, 'read-only body', true)
        );
        expect(editor.getOption(monaco.editor.EditorOption.readOnly)).to.equal(true);

        renderPortal(node, false, 'read-only body', true);
        renderPortal(node, true, 'editable body', false);

        expect(editor.getOption(monaco.editor.EditorOption.readOnly)).to.equal(false);
    });

    it('should reset options which are no longer set', () => {
        const editor = renderCapturingEditor(() =>
            renderEditor({ contentId: 'a', value: 'content', readOnly: true })
        );
        expect(editor.getOption(monaco.editor.EditorOption.readOnly)).to.equal(true);

        renderEditor({ contentId: 'a', value: 'content' });

        expect(editor.getOption(monaco.editor.EditorOption.readOnly)).to.equal(false);
    });

    it('should keep editable content and undo history whilst its portal is detached', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const render = (attached: boolean, value: string) =>
            renderPortal(node, attached, value, false);

        render(true, 'original');
        const [model] = getModelFor('original');
        render(true, 'edited');
        expect(model.canUndo()).to.equal(true);

        render(false, 'edited');
        render(true, 'edited');
        expect(model.isDisposed()).to.equal(false);
        expect(model.getValue()).to.equal('edited');
        expect(model.canUndo()).to.equal(true);

        render(false, 'edited');
        render(true, 'edited again');
        expect(model.isDisposed()).to.equal(false);
        expect(model.getValue()).to.equal('edited again');
    });

    it('should keep the language of editable content whilst its portal is detached', () => {
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        renderPortal(node, true, 'plain text content', false);
        const [model] = getModelFor('plain text content');
        const attachedLanguage = languageOf(model);

        renderPortal(node, false, 'plain text content', false);

        expect(model.isDisposed()).to.equal(false);
        expect(languageOf(model)).to.equal(attachedLanguage);
        expect(languageOf(model)).not.to.equal('javascript');
    });

    it('should use a new model for a new content id, even with identical content', () => {
        renderEditor({ contentId: 'a', value: 'identical content' });
        const [editableModel] = getModelFor('identical content');

        renderEditor({ contentId: 'b', value: 'identical content' });
        const [secondEditableModel] = getModelFor('identical content');
        expect(editableModel.isDisposed()).to.equal(true);
        expect(secondEditableModel).not.to.equal(editableModel);
        expect(secondEditableModel.canUndo()).to.equal(false);

        renderEditor({ contentId: 'c', value: 'identical content', readOnly: true });
        const [readOnlyModel] = getModelFor('identical content');
        expect(secondEditableModel.isDisposed()).to.equal(true);
        expect(readOnlyModel).not.to.equal(secondEditableModel);
    });

    it('should refuse to show portalled content without a language', () => {
        // Types require a language for content, but raw OutPortal props are all optional:
        const node = portals.createHtmlPortalNode<typeof SelfSizedEditor>();
        const render = () => ReactDOM.render(
            <Provider uiStore={uiStore}>
                <ThemeProvider theme={lightTheme}>
                    <div>
                        <portals.InPortal node={node}>
                            <SelfSizedEditor contentId={null} />
                        </portals.InPortal>
                        <portals.OutPortal<typeof SelfSizedEditor> node={node} contentId='a' value='{}' />
                    </div>
                </ThemeProvider>
            </Provider>,
            container
        );

        // React's dev build also reports errors as uncaught, which would fail the test:
        const originalOnError = window.onerror;
        window.onerror = () => true;
        try {
            expect(render).to.throw('Editor content cannot be shown without a language');
        } finally {
            window.onerror = originalOnError;
        }
    });

    it('should apply language changes to uncontrolled content', () => {
        const renderUncontrolled = (language: string) => ReactDOM.render(
            <Provider uiStore={uiStore}>
                <ThemeProvider theme={lightTheme}>
                    <div>
                        <SelfSizedEditor contentId={null} defaultValue='uncontrolled content' language={language} />
                    </div>
                </ThemeProvider>
            </Provider>,
            container
        );

        renderUncontrolled('text');
        const [model] = getModelFor('uncontrolled content');
        renderUncontrolled('json');

        expect(languageOf(model)).to.equal('json');
    });

    it('should update the language', () => {
        renderEditor({ contentId: 'a', value: '{}', language: 'text' });
        renderEditor({ contentId: 'a', value: '{}', language: 'json' });

        const [model] = getModelFor('{}');
        expect(languageOf(model)).to.equal('json');
    });

    it('should dispose its model on unmount', () => {
        renderEditor({ contentId: 'a', value: 'unmounted content', readOnly: true });
        const [model] = getModelFor('unmounted content');

        ReactDOM.unmountComponentAtNode(container);

        expect(model.isDisposed()).to.equal(true);
    });

    it('should dispose a replacement model on unmount', () => {
        renderEditor({ contentId: 'a', value: 'first content', readOnly: true });
        renderEditor({ contentId: 'a', value: 'replacement content', readOnly: true });
        const [model] = getModelFor('replacement content');

        ReactDOM.unmountComponentAtNode(container);

        expect(model.isDisposed()).to.equal(true);
    });
});
