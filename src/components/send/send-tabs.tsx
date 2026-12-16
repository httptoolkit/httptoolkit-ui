import * as _ from 'lodash';
import * as React from 'react';
import { observer } from 'mobx-react-lite';

import { css, styled } from '../../styles';

import { RequestInput, SendRequest } from '../../model/send/send-request-model';
import { getMethodColor } from '../../model/events/categorization';
import { ContextMenuItem } from '../../model/ui/context-menu';

import { TextInput, UnstyledButton } from '../common/inputs';
import { IconButton } from '../common/icon-button';

export const TAB_BAR_HEIGHT = '38px';

const TabsContainer = styled.div.attrs(() => ({
    role: 'tablist'
}))`
    width: 100%;
    height: ${TAB_BAR_HEIGHT};
    box-sizing: border-box;

    color: ${p => p.theme.mainColor};
    background-color: ${p => p.theme.mainLowlightBackground};

    font-size: ${p => p.theme.textSize};

    display: flex;
    flex-direction: row;
    align-items: end;
`;

const TabContainer = styled.div<{ selected: boolean }>`
    box-sizing: border-box;

    width: 200px;
    height: ${TAB_BAR_HEIGHT};

    flex-grow: 0;
    flex-shrink: 1;
    overflow: hidden;

    display: flex;
    flex-direction: row;

    ${p => p.selected
        ? css`
            margin-bottom: -1px;

            border-bottom: 3px solid ${p => p.theme.popColor};

            background-color: ${p => p.theme.mainBackground};
            box-shadow: 0 0 10px 0 rgba(0,0,0,${p => p.theme.boxShadowAlpha});
            z-index: 1;
        `
        : css`
            background-color: ${p => p.theme.mainLowlightBackground};

            border-bottom: 3px solid transparent;

            &:hover {
                background-color: ${p => p.theme.mainBackground};
            }
        `
    }
`;

const TabMethodMarker = styled.span<{ method: string }>`
    color: ${p => getMethodColor(p.method)};
    font-size: ${p => p.theme.textInputFontSize};
    margin-right: 5px;
`;

const TabName = styled.span`
    &:empty::before {
        content: 'New request';
        font-style: italic;
        opacity: ${p => p.theme.lowlightTextOpacity};
        text-align: center;
    }
`;

const TabNameInput = styled(TextInput)`
    flex-basis: 100%;
    flex-grow: 1;
    flex-shrink: 1;

    margin: 6px;
    padding: 0 6px;

    font-size: ${p => p.theme.textSize};
`;

const CloseTabButton = styled(IconButton)`
`;

const AddTabButton = styled(IconButton)`
    align-self: center;
`;

const TabButton = styled(UnstyledButton).attrs((p: { selected: boolean }) => ({
    role: 'tab',
    'aria-selected': p.selected.toString(),
    'tabindex': p.selected ? '0' : '-1'
}))`
    flex-basis: 100%;
    flex-grow: 1;
    flex-shrink: 1;

    text-align: left;
    text-overflow: ellipsis;
    overflow: hidden;
    white-space: nowrap;

    padding: 0 10px;

    :focus-visible {
        outline: none;
        font-weight: bold;

        & + ${CloseTabButton} {
            color: ${p => p.theme.popColor};
        }
    }
`;

const TabNameEditor = (props: {
    initialName: string,
    onSave: (name: string, viaKeyboard: boolean) => void,
    onCancel: () => void
}) => {
    const [name, setName] = React.useState(props.initialName);
    const isDoneRef = React.useRef(false);

    const finish = (save: boolean, viaKeyboard: boolean) => {
        if (isDoneRef.current) return;
        isDoneRef.current = true;
        if (save) props.onSave(name, viaKeyboard);
        else props.onCancel();
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        // Stop tab-list key handling (Delete to close, arrows to move, etc) while typing:
        event.stopPropagation();

        if (event.key === 'Enter') finish(true, true);
        else if (event.key === 'Escape') finish(false, true);
    };

    return <TabNameInput
        aria-label='Tab name'
        placeholder='Tab name'
        value={name}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        onBlur={() => finish(true, false)}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
    />;
};

const SendTab = observer((props: {
    sendRequest: SendRequest,
    isSelectedTab: boolean,
    isRenaming: boolean,
    onSelectTab: (request: SendRequest) => void,
    onCloseTab: (request: SendRequest) => void,
    onStartRename: (request: SendRequest) => void,
    onRename: (request: SendRequest, name: string) => void,
    onEndRename: (refocusTab: boolean) => void,
    onContextMenu: (event: React.MouseEvent, request: SendRequest) => void
}) => {
    const { request, name } = props.sendRequest;
    const urlLabel = request.url.replace(/^https?:\/\//, '');

    const onTabClick = React.useCallback(() => {
        props.onSelectTab(props.sendRequest)
    }, [props.onSelectTab, props.sendRequest]);

    const onTaxAuxClick = React.useCallback((event: React.MouseEvent<HTMLDivElement>) => {
        if (event.button === 1) { // Middle mouse click
            props.onCloseTab(props.sendRequest);
        }
    }, [props.onCloseTab, props.sendRequest]);

    const onCloseClick = React.useCallback((event: React.SyntheticEvent) => {
        props.onCloseTab(props.sendRequest);
        event.stopPropagation();
    }, [props.onCloseTab, props.sendRequest]);

    const onContextMenu = React.useCallback((event: React.MouseEvent) => {
        props.onContextMenu(event, props.sendRequest);
    }, [props.onContextMenu, props.sendRequest]);

    const onDoubleClick = React.useCallback(() => {
        props.onStartRename(props.sendRequest);
    }, [props.onStartRename, props.sendRequest]);

    const onSaveName = React.useCallback((newName: string, viaKeyboard: boolean) => {
        props.onRename(props.sendRequest, newName);
        props.onEndRename(viaKeyboard);
    }, [props.onRename, props.onEndRename, props.sendRequest]);

    const onCancelRename = React.useCallback(() => {
        props.onEndRename(true);
    }, [props.onEndRename]);

    return <TabContainer
        selected={props.isSelectedTab}
        onClick={onTabClick}
        onAuxClick={onTaxAuxClick}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
    >
        { props.isRenaming
            ? <TabNameEditor
                initialName={name ?? ''}
                onSave={onSaveName}
                onCancel={onCancelRename}
            />
            : <TabButton
                selected={props.isSelectedTab}
                tabIndex={props.isSelectedTab ? 0 : -1}
                title={name ? `${name} (${request.method} ${urlLabel})` : undefined}
            >
                { name
                    ? <TabName>{ name }</TabName>
                    : <>
                        <TabMethodMarker method={request.method}>
                            { request.method }
                        </TabMethodMarker>

                        <TabName>{ urlLabel }</TabName>
                    </>
                }
            </TabButton>
        }

        {
            props.isSelectedTab && !props.isRenaming && <CloseTabButton
                title='Close this tab'
                icon={['fas', 'times']}
                onClick={onCloseClick}
                tabIndex={-1} // No focus - keyboard closes via 'Delete' instead
            />
        }
    </TabContainer>;
});

export const SendTabs = observer((props: {
    sendRequests: Array<SendRequest>;
    selectedTab: SendRequest;
    onSelectTab: (sendRequest: SendRequest) => void;
    onMoveSelection: (distance: number) => void;
    onCloseTab: (sendRequest: SendRequest) => void;
    onRenameTab: (sendRequest: SendRequest, name: string) => void;
    onAddTab: (requestInput?: RequestInput) => void;
    onContextMenu: (event: React.MouseEvent, items: readonly ContextMenuItem<void>[]) => void;
}) => {
    const containerRef = React.useRef<HTMLDivElement>(null);
    const [renamingTabId, setRenamingTabId] = React.useState<string | undefined>();

    const startRename = React.useCallback((sendRequest: SendRequest) => {
        props.onSelectTab(sendRequest);
        setRenamingTabId(sendRequest.id);
    }, [props.onSelectTab]);

    const focusSelectedEvent = React.useCallback(() => {
        const container = containerRef.current;
        if (!container) return;

        const selectedTab = container.querySelector('[role=tab][aria-selected=true]') as HTMLButtonElement;
        if (!selectedTab) return;
        selectedTab.focus();
    }, [containerRef]);

    const endRename = React.useCallback((refocusTab: boolean) => {
        setRenamingTabId(undefined);
        if (refocusTab) requestAnimationFrame(() => focusSelectedEvent());
    }, [focusSelectedEvent]);

    const onKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLElement>) => {
        // Note that selected tab === focused tab so no worries differentiating the two
        if (event.key === 'F2') {
            startRename(props.selectedTab);
            return;
        } else if (event.key === 'Delete') {
            props.onCloseTab(props.selectedTab);
        } else if (event.key === 'ArrowRight') {
            props.onMoveSelection(1);
        } else if (event.key === 'ArrowLeft') {
            props.onMoveSelection(-1);
        } else if (event.key === 'Home') {
            props.onMoveSelection(-Infinity);
        } else if (event.key === 'End') {
            props.onMoveSelection(Infinity);
        } else {
            return;
        }

        // In all the above cases, we want to update the focus to match:
        requestAnimationFrame(() => focusSelectedEvent());
    }, [props.onCloseTab, props.selectedTab, props.onMoveSelection, focusSelectedEvent, startRename]);

    const onAddButtonKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLElement>) => {
        event.stopPropagation();
    }, []);

    const onContextMenu = React.useCallback((event: React.MouseEvent, request: SendRequest) => {
        event.preventDefault();
        props.onContextMenu(event, [
            {
                type: 'option',
                label: 'Rename Tab',
                callback: () => startRename(request)
            },
            {
                type: 'option',
                label: 'Duplicate Tab',
                callback: () => props.onAddTab(new RequestInput(request.request))
            },
            {
                type: 'option',
                label: 'Close Tab',
                callback: () => props.onCloseTab(request)
            },
            {
                type: 'option',
                label: 'Close Other Tabs',
                callback: () => {
                    const tabs = [...props.sendRequests];
                    for (let tab of tabs) {
                        if (tab !== request) props.onCloseTab(tab);
                    }
                }
            }
        ]);
    }, [props.onAddTab, props.onCloseTab, props.sendRequests, startRename]);

    return <TabsContainer
        ref={containerRef}
        onKeyDown={onKeyDown}
    >
        {
            props.sendRequests.map((sendRequest) => {
                const isSelectedTab = props.selectedTab === sendRequest;
                return <SendTab
                    key={sendRequest.id}
                    sendRequest={sendRequest}
                    isSelectedTab={isSelectedTab}
                    isRenaming={renamingTabId === sendRequest.id}
                    onSelectTab={props.onSelectTab}
                    onCloseTab={props.onCloseTab}
                    onStartRename={startRename}
                    onRename={props.onRenameTab}
                    onEndRename={endRename}
                    onContextMenu={onContextMenu}
                />
            })
        }

        <AddTabButton
            title='Add another tab to send a new request'
            icon={['fas', 'plus']}
            onKeyDown={onAddButtonKeyDown}
            onClick={() => props.onAddTab()}
        />
    </TabsContainer>
});