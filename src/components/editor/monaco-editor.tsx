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
            theme: null,
            options: {},
            className: null
        };

        private containerElement: HTMLDivElement | null = null;
        private editor: MonacoTypes.editor.IStandaloneCodeEditor | undefined;
        private contentChangeSubscription: MonacoTypes.IDisposable | undefined;

        // Set whilst we update the content ourselves, so we don't report that as a change
        private preventTriggerChangeEvent = false;

        // What we've last applied to (or for value, received from) the editor. Tracked here rather
        // than read from prevProps, because portals reset props to {} whilst detached, and those
        // props are ignored.
        private lastValue: string | undefined = undefined;
        private lastContentId: string | null | undefined = undefined;
        private lastLanguage: string | undefined = undefined;
        private lastOptions: MonacoEditorProps['options'] = undefined;

        private assignRef = (component: HTMLDivElement | null) => {
            this.containerElement = component;
        };

        componentDidMount() {
            if (!this.containerElement) return;

            const { value, defaultValue, className, theme, options, contentId } = this.props;
            const language = this.getLanguage() ?? 'plaintext';
            this.lastValue = value ?? undefined;
            this.lastContentId = contentId;
            this.lastLanguage = language;
            this.lastOptions = options;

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
            const { value, theme, height, width } = this.props;
            const editor = this.editor;
            if (!editor) return;

            if (prevProps.theme !== theme && theme) {
                monaco.editor.setTheme(theme);
            }

            const language = this.getLanguage();
            if (!language) {
                // No language means we're detached. Drop read-only content to avoid
                // retaining it, other avoid resetting & losing editable undo content.
                const model = editor.getModel();
                if (this.lastOptions?.readOnly && model && model.getValueLength() > 0) {
                    this.replaceModel('', this.lastLanguage!);
                    this.lastValue = undefined;
                }
                return;
            }

            if (value != null) this.syncValue(value, language);
            this.syncLanguage(language);
            this.syncOptions();

            if (width !== prevProps.width || height !== prevProps.height) {
                editor.layout();
            }
        }

        private getLanguage(): string | undefined {
            const { language, value } = this.props;
            if (!language && value != null) {
                throw new Error('Editor content cannot be shown without a language');
            }
            return language || undefined;
        }

        // Read-only content is never edited in place, so any new value is a new document. Editable
        // content is a new document only if its content id changes - otherwise we apply the change
        // as an edit, so it can be undone. New documents get a new model, because replacing all
        // content with an edit is slow for large documents, and Monaco retains all replaced text
        // in the model until it's disposed.
        private syncValue(value: string, language: string) {
            const editor = this.editor!;
            const model = editor.getModel();
            if (!model) return;

            const { contentId, options } = this.props;
            const isNewContentId = contentId !== this.lastContentId;
            this.lastContentId = contentId;

            // A new content id is always a new document, even with identical content, so that it
            // never inherits another document's undo history, markers, etc.
            const isUnchanged = !isNewContentId && (
                value === this.lastValue ||
                (value.length === model.getValueLength() && value === model.getValue())
            );
            this.lastValue = value;
            if (isUnchanged) return;

            if (isNewContentId || options?.readOnly) {
                this.replaceModel(value, language);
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

        private syncLanguage(language: string) {
            const model = this.editor?.getModel();
            if (!model || language === this.lastLanguage) return;

            monaco.editor.setModelLanguage(model, language);
            this.lastLanguage = language;
        }

        private syncOptions() {
            const { options, className } = this.props;
            if (options === this.lastOptions) return;

            // Monaco merges option updates, so we need to reset missing options explicitly:
            const removedOptions: Record<string, undefined> = {};
            for (const key of Object.keys(this.lastOptions ?? {})) {
                if (!(key in (options ?? {}))) removedOptions[key] = undefined;
            }

            this.editor!.updateOptions({
                ...removedOptions,
                ...(className ? { extraEditorClassName: className } : {}),
                ...options
            });
            this.lastOptions = options;
        }

        private replaceModel(value: string, language: string) {
            const editor = this.editor!;
            const oldModel = editor.getModel();
            editor.setModel(monaco.editor.createModel(value, language));
            this.lastLanguage = language;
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
