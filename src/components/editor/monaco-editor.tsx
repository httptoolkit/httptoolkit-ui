import * as React from 'react';
import type * as MonacoTypes from 'monaco-editor';

export interface MonacoEditorProps {
    width?: string | number;
    height?: string | number;
    value?: string | null;
    defaultValue?: string;
    // Identifies the document shown. A new id means a new document, rather than an edit.
    contentId?: string | null;
    language?: string;
    theme?: string | null;
    className?: string | null;
    options?: MonacoTypes.editor.IStandaloneEditorConstructionOptions;
    editorDidMount?: (
        editor: MonacoTypes.editor.IStandaloneCodeEditor,
        monaco: typeof MonacoTypes
    ) => void;
    onChange?: (value: string, event: MonacoTypes.editor.IModelContentChangedEvent) => void;
}

const processSize = (size: string | number) =>
    !/^\d+$/.test(size.toString()) ? size : `${size}px`;

// A minimal React wrapper for a Monaco editor instance. Takes the Monaco API as an argument,
// so that this can be defined without loading Monaco itself, which is loaded asynchronously.
export function buildMonacoEditor(monaco: typeof MonacoTypes) {
    return class MonacoEditor extends React.Component<MonacoEditorProps> {

        static defaultProps = {
            width: '100%',
            height: '100%',
            value: null,
            defaultValue: '',
            language: 'javascript',
            theme: null,
            options: {},
            className: null
        };

        private containerElement: HTMLDivElement | null = null;
        private editor: MonacoTypes.editor.IStandaloneCodeEditor | undefined;
        private contentChangeSubscription: MonacoTypes.IDisposable | undefined;

        // Set whilst we update the content ourselves, so we don't report that as a change
        private preventTriggerChangeEvent = false;

        // The last value & content id applied to or emitted from the editor. Tracked here rather
        // than read from props, because portals reset props to {} whilst detached.
        private lastValue: string | null | undefined = undefined;
        private lastContentId: string | null | undefined = undefined;

        private assignRef = (component: HTMLDivElement | null) => {
            this.containerElement = component;
        };

        componentDidMount() {
            if (!this.containerElement) return;

            const { value, defaultValue, language, className, theme, options, contentId } = this.props;
            this.lastValue = value;
            this.lastContentId = contentId;

            this.editor = monaco.editor.create(this.containerElement, {
                value: value ?? defaultValue,
                language,
                ...(className ? { extraEditorClassName: className } : {}),
                ...options,
                ...(theme ? { theme } : {})
            });

            this.props.editorDidMount?.(this.editor, monaco);

            const editor = this.editor;
            this.contentChangeSubscription = editor.onDidChangeModelContent((event) => {
                if (!this.preventTriggerChangeEvent) {
                    const newValue = editor.getValue();
                    this.lastValue = newValue;
                    this.props.onChange?.(newValue, event);
                }
            });
        }

        componentDidUpdate(prevProps: MonacoEditorProps) {
            const { language, theme, height, options, width, className } = this.props;
            const editor = this.editor;
            if (!editor) return;

            this.syncValue(prevProps);
            const model = editor.getModel();

            if (model && prevProps.language !== language) {
                monaco.editor.setModelLanguage(model, language!);
            }

            if (prevProps.theme !== theme && theme) {
                monaco.editor.setTheme(theme);
            }

            if (width !== prevProps.width || height !== prevProps.height) {
                editor.layout();
            }

            if (prevProps.options !== options) {
                // Monaco merges option updates, so options which are no longer set would keep their
                // previous value (e.g. staying read-only). Setting them as undefined resets them.
                const removedOptions: Record<string, undefined> = {};
                for (const key of Object.keys(prevProps.options ?? {})) {
                    if (!(key in (options ?? {}))) removedOptions[key] = undefined;
                }

                editor.updateOptions({
                    ...removedOptions,
                    ...(className ? { extraEditorClassName: className } : {}),
                    ...options
                });
            }
        }

        // Read-only content is never edited in place, so any new value is a new document. Editable
        // content is a new document only if its content id changes - otherwise we apply the change
        // as an edit, so it can be undone. New documents get a new model, because replacing all
        // content with an edit is slow for large documents, and Monaco retains all replaced text
        // in the model until it's disposed.
        private syncValue(prevProps: MonacoEditorProps) {
            const editor = this.editor;
            const model = editor?.getModel();
            if (!editor || !model) return;

            const { value, contentId, options } = this.props;
            if (value == null) {
                // Typically our portal has been detached. Read-only content can always be shown
                // again later, so we drop it rather than retaining it, but we keep editable
                // content (and its undo history) until we're reattached.
                if (prevProps.options?.readOnly && model.getValueLength() > 0) {
                    this.replaceModel('');
                    this.lastValue = undefined;
                }
                return;
            }

            const isNewDocument = !!options?.readOnly || contentId !== this.lastContentId;
            this.lastContentId = contentId;

            if (value === this.lastValue) return;
            this.lastValue = value;

            if (value.length === model.getValueLength() && value === model.getValue()) return;

            if (isNewDocument) {
                this.replaceModel(value);
            } else {
                this.preventTriggerChangeEvent = true;
                editor.pushUndoStop();
                model.pushEditOperations([], [{
                    range: model.getFullModelRange(),
                    text: value
                }], () => null);
                editor.pushUndoStop();
                this.preventTriggerChangeEvent = false;
            }
        }

        private replaceModel(value: string) {
            const editor = this.editor!;
            const oldModel = editor.getModel();
            editor.setModel(monaco.editor.createModel(value, this.props.language));
            // The original model is owned & disposed by the editor, but later ones are ours:
            if (oldModel && !oldModel.isDisposed()) oldModel.dispose();
        }

        componentWillUnmount() {
            const model = this.editor?.getModel();
            this.editor?.dispose();
            if (model && !model.isDisposed()) model.dispose();
            this.contentChangeSubscription?.dispose();
        }

        render() {
            const style = {
                width: processSize(this.props.width!),
                height: processSize(this.props.height!)
            };

            return <div
                ref={this.assignRef}
                style={style}
                className='react-monaco-editor-container'
            />;
        }
    };
}
