import * as _ from 'lodash';
import * as React from 'react';
import { action, observable, reaction, runInAction } from 'mobx';
import { disposeOnUnmount, observer } from 'mobx-react';

import { RawHeaders } from '../../types';
import {
    getEnabledHeaders,
    HEADER_NAME_PATTERN,
    ToggleableRawHeaders
} from '../../model/http/headers';

import { EditablePairs, Pair, PairsArray } from './editable-pairs';

const rawHeadersAsEditablePairs = (rawHeaders: ToggleableRawHeaders): PairsArray =>
    rawHeaders.map(([key, value, options]) => {
        const pair: Pair = { key, value };
        // HTTP/2 pseudo-headers can't be edited:
        if (key.startsWith(':')) pair.readOnly = true;
        if (options?.disabled) pair.disabled = true;
        return pair;
    });

const outputToRawHeaders = (output: PairsArray): ToggleableRawHeaders =>
    output.map(({ key, value, disabled }) => disabled
        ? [key, value, { disabled: true }]
        : [key, value]
    );

const stripPseudoHeaders = (headers: PairsArray): PairsArray =>
    // Strip leading colons - HTTP/2 headers should never be entered raw (but don't lower case)
    headers.map((pair) => ({
        ...pair,
        key: !pair.readOnly && pair.key.startsWith(':')
            ? pair.key.slice(1)
            : pair.key
    }));

const stripPseudoHeadersAndLowercase = (headers: PairsArray): PairsArray =>
    // Lowercase header keys, and strip any leading colons - HTTP/2 headers should never be entered raw
    headers.map((pair) => ({
        ...pair,
        key: !pair.readOnly && pair.key.startsWith(':')
            ? pair.key.slice(1).toLowerCase()
            : pair.key.toLowerCase()
    }));

interface EditableRawHeadersProps {
    headers: ToggleableRawHeaders;
    onChange: (headers: ToggleableRawHeaders) => void;

    // It's unclear whether you're strictly allowed completely empty header values, but it's definitely
    // not recommended and poorly supported. By default we disable it except for special use cases.
    allowEmptyValues?: boolean;

    // By default, we lowercase headers. This isn't strictly required, but it's generally clearer,
    // simpler, and semantically meaningless. HTTP/2 is actually even forced lowercase on the wire.
    // Nonetheless, sometimes (breakpoints) you want to ignore that and edit with case regardless
    // because the real raw headers have existing cases and otherwise it's weird:
    preserveKeyCase?: boolean;

    // Show a toggle per header, to switch headers off without removing them
    allowDisabling?: boolean;
}

export const EditableRawHeaders = observer((
    props: EditableRawHeadersProps
) => {
    const { headers, onChange, allowEmptyValues, preserveKeyCase, allowDisabling } = props;

    return <EditablePairs<ToggleableRawHeaders>
        pairs={rawHeadersAsEditablePairs(headers)}
        onChange={onChange}
        transformInput={
            preserveKeyCase
            ? stripPseudoHeaders
            : stripPseudoHeadersAndLowercase
        }
        convertResult={outputToRawHeaders}

        allowEmptyValues={allowEmptyValues}
        allowDisabling={allowDisabling}

        keyValidation={HEADER_NAME_PATTERN}
        keyTitle="Header names must contain only alphanumeric characters and !#$%&'*+-.^_`|~ symbols"

        keyPlaceholder='Header name'
        valuePlaceholder='Header value'
    />;
});

interface EditableHeadersProps<T> {
    headers: T;

    convertToRawHeaders: (input: T) => RawHeaders;
    convertFromRawHeaders: (headers: RawHeaders) => T;

    onChange: (headers: T) => void;
    onInvalidState?: () => void;

    // It's unclear whether you're strictly allowed completely empty header values, but it's definitely
    // not recommended and poorly supported. By default we disable it except for special use cases.
    allowEmptyValues?: boolean;
}

// Editable headers acts as a wrapper around the raw header pair modification, converting to and from other
// formats (most commonly header objects, rather than arrays) whilst avoiding unnecessary updates that
// cause churn in the UI due to unrepresentable states in that format (e.g. duplicate headers that aren't
// directly next to each other). This allows you to edit as if the data was in raw header format, but
// get different data live as it changes, without collapsing to that state until later.
@observer
export class EditableHeaders<T> extends React.Component<EditableHeadersProps<T>> {

    @observable
    private rawHeaders: RawHeaders = this.props.convertToRawHeaders(this.props.headers);

    private output: T = this.props.headers;

    componentDidMount() {
        // Watch the input, but only update our state if its materially different
        // to the last output we returned.
        disposeOnUnmount(this, reaction(
            () => this.props.headers,
            (input) => {
                if (!_.isEqual(input, this.output)) {
                    const newInput = this.props.convertToRawHeaders(input);
                    runInAction(() => {
                        this.rawHeaders = newInput;
                    });
                }
            }
        ));
    }

    @action.bound
    onChangeRawHeaders(output: ToggleableRawHeaders) {
        const rawHeaders = getEnabledHeaders(output);
        this.rawHeaders = rawHeaders;

        const { allowEmptyValues, convertFromRawHeaders, onChange, onInvalidState } = this.props;

        if (allowEmptyValues) {
            this.output = convertFromRawHeaders(rawHeaders);
            onChange(this.output);
        } else {
            if (rawHeaders.some((([_, value]) => !value))) return onInvalidState?.();
            if (rawHeaders.some(([key]) => !key)) return onInvalidState?.();

            this.output = convertFromRawHeaders(rawHeaders);
            onChange(this.output);
        }
    }

    render() {
        const { allowEmptyValues } = this.props;
        const { rawHeaders, onChangeRawHeaders } = this;

        return <EditableRawHeaders
            headers={rawHeaders}
            onChange={onChangeRawHeaders}
            allowEmptyValues={allowEmptyValues}
        />;
    }

}