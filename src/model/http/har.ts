import * as _ from 'lodash';
import * as dateFns from 'date-fns';
import * as HarFormat from 'har-format';
import * as HarValidator from 'har-validator';
import * as querystring from 'querystring';

import {
    Headers,
    Trailers,
    HtkRequest,
    HarRequest,
    HarResponse,
    CollectedEvent,
    TimingEvents,
    FailedTlsConnection,
    InputWebSocketMessage,
    TlsSocketMetadata,
    ViewableEvent,
    HttpExchangeView,
    MessageBody,
    RawHeaders,
    RawTrailers,
    InputRawPassthrough,
    InputRTCPeerConnected,
    InputRTCExternalPeerAttached,
    RTCStream
} from '../../types';

import { bufferToString, stringToBuffer } from '../../util/buffer';
import { getHeaderValues, getHeaderValue } from './headers';
import { ObservablePromise, observablePromise } from '../../util/observable';
import { unreachableCheck } from '../../util/error';

import { UI_VERSION } from '../../services/service-versions';
import { getStatusMessage } from './http-docs';
import { StreamMessage } from '../events/stream-message';
import { QueuedEvent } from '../events/events-store';
import type { RawTunnel } from '../raw-tunnel';
import type { RTCConnection } from '../webrtc/rtc-connection';
import type { RTCDataChannel } from '../webrtc/rtc-data-channel';
import type { RTCMediaTrack } from '../webrtc/rtc-media-track';
import { parseCookieHeader, parseSetCookieHeader } from './cookies';

const UTF8Decoder = new TextDecoder('utf8', { fatal: true });

export interface Har extends HarFormat.Har {
    log: HarLog;
}

export interface HarGenerationOptions {
    // Bodies to leave out, to limit the HAR's size:
    droppedBodies?: ReadonlySet<MessageBody>;
}

interface HarLog extends HarFormat.Log {
    // Custom fields to expose non-HTTP traffic:
    _tlsErrors: HarTlsErrorEntry[];
    _rawTunnels?: HarRawTunnelEntry[];
    _rtcConnections?: HarRTCConnectionEntry[];

    // Our extended version of HAR entries:
    entries: HarEntry[];
}

export type RequestContentData = {
    text: string;
    size: number;
    encoding: 'base64';
    comment?: string;
};

export interface ExtendedHarRequest extends HarFormat.Request {
    _requestBodyStatus?:
        | 'discarded:too-large'
        | 'discarded:not-representable' // to indicate that extended field `_content` is populated with base64 `postData`
        | 'discarded:not-decodable';
    _content?: RequestContentData;
    _trailers?: HarFormat.Header[];
}

export interface ExtendedHarResponse extends HarFormat.Response {
    _responseBodyStatus?:
        | 'discarded:too-large'
        | 'discarded:not-decodable';
    _trailers?: HarFormat.Header[];
}

export interface HarEntry extends HarFormat.Entry {
    request: ExtendedHarRequest;
    response: ExtendedHarResponse;
    _resourceType?: 'websocket';
    _webSocketMessages?: HarStreamMessage[];
    _webSocketClose?: {
        code?: number;
        reason?: string;
        timestamp?: number;
    } | 'aborted'
    _pinned?: true;
}

// The format of Chrome's _webSocketMessages, which we use for all message streams:
export interface HarStreamMessage {
    type: 'send' | 'receive'; // From the client's perspective
    opcode: 1 | 2; // Text or binary
    data: string; // UTF-8 for text, base64 for binary
    time: number; // Epoch timestamp, as a float in seconds
}

export interface HarRawTunnelEntry {
    startedDateTime: string;
    time?: number; // Duration in ms, if closed (-1 if closed at an unknown time)
    clientIPAddress: string;
    clientPort: number;
    hostname: string;
    port: number;
    messages: HarStreamMessage[];
    pinned?: true;
}

export interface HarRTCConnectionEntry {
    startedDateTime: string;
    time?: number; // Duration in ms, if closed (-1 if closed at an unknown time)
    peerId: string;
    metadata: InputRTCPeerConnected['metadata'];
    localSessionDescription: InputRTCPeerConnected['localSessionDescription'];
    remoteSessionDescription: InputRTCPeerConnected['remoteSessionDescription'];
    selectedLocalCandidate: InputRTCPeerConnected['selectedLocalCandidate'];
    selectedRemoteCandidate: InputRTCPeerConnected['selectedRemoteCandidate'];
    externalConnection?: InputRTCExternalPeerAttached['externalConnection'];
    dataChannels: HarRTCDataChannelEntry[];
    mediaTracks: HarRTCMediaTrackEntry[];
    pinned?: true;
}

export interface HarRTCDataChannelEntry {
    startedDateTime: string;
    time?: number; // Duration in ms, if closed
    channelId: number;
    label: string;
    protocol: string;
    messages: HarStreamMessage[];
    pinned?: true;
}

export interface HarRTCMediaTrackEntry {
    startedDateTime: string;
    time?: number; // Duration in ms, if closed
    mid: string;
    type: string;
    direction: string;
    stats: Array<{
        time: number; // Epoch timestamp, as a float in seconds
        totalBytesSent: number;
        totalBytesReceived: number;
    }>;
    pinned?: true;
}

export type HarTlsErrorEntry = {
    startedDateTime: string;
    time: number; // Floating-point high-resolution duration, in ms
    hostname?: string; // Undefined if connection fails before hostname received
    cause: FailedTlsConnection['failureCause'];

    tlsMetadata?: TlsSocketMetadata;

    clientIPAddress?: string;
    clientPort?: number;
}

export async function generateHar(
    events: readonly ViewableEvent[],
    options: HarGenerationOptions = {}
): Promise<Har> {
    const { exchanges, log } = prepareHar(events, generateHarMessages);
    const entries = await Promise.all(exchanges.map(e => generateHarHttpEntry(e, options)));
    return { log: { ...log, entries } };
}

type MapMessages<T> = (messages: readonly StreamMessage[], origin: HarTimeOrigin) => T;

// Order exchanges before decoding bodies so streaming exports can process one at a time.
export function prepareHar<T>(events: readonly ViewableEvent[], mapMessages: MapMessages<T>) {
    const [allExchanges, otherEvents] = _.partition(events, e => e.isHttp()) as [
        HttpExchangeView[], CollectedEvent[]
    ];

    // Filter out exchanges with client errors (fundamental request parsing failures) -
    // these contain best-guess data that may not be valid in a HAR:
    const exchanges = allExchanges.filter(e =>
        !e.tags.some(tag => tag.startsWith('client-error:'))
    );

    const errors = otherEvents.filter(e => e.isTlsFailure()) as FailedTlsConnection[];
    const rawTunnels = otherEvents.filter((e): e is RawTunnel => e.isRawTunnel());
    const rtcEvents = otherEvents.filter((e): e is RTCConnection | RTCStream => e.isRTC());

    const sourcePages = getSourcesAsHarPages(exchanges);
    const now = Date.now();
    exchanges.sort((a, b) =>
        (a.timingEvents.startTime ?? now) - (b.timingEvents.startTime ?? now)
    );

    return {
        exchanges,
        log: {
            version: "1.2",
            creator: {
                name: "HTTP Toolkit",
                version: UI_VERSION
            },
            pages: sourcePages,
            _tlsErrors: errors.map(generateHarTlsError),
            ...(rawTunnels.length
                ? { _rawTunnels: rawTunnels.map(t => generateHarRawTunnel(t, mapMessages)) }
                : {}
            ),
            ...(rtcEvents.length
                ? { _rtcConnections: generateHarRTCConnections(rtcEvents, mapMessages) }
                : {}
            )
        }
    };
}

function asHarHeaders(headers: RawHeaders | RawTrailers) {
    return headers.map(([name, value]) => ({ name, value }));
}

function asHtkHeaders(headers: HarFormat.Header[]) {
    return _(headers)
        .keyBy((header) => header.name)
        .mapKeys((_, headerName) => headerName.toLowerCase())
        .mapValues((header) => header.value)
        .value() as Headers;
}

function asHarRequestCookies(headers: Headers) {
    const combinedHeader = getHeaderValues(headers, 'cookie').join('; ');
    try {
        return parseCookieHeader(combinedHeader);
    } catch (e) {
        console.warn('Could not parse request cookies for HAR', combinedHeader);
        return [];
    }
}

function asHarResponseCookies(headers: Headers) {
    const setCookieHeaders = getHeaderValues(headers, 'set-cookie');
    try {
        // HAR has specific opinions about which fields to include and their casing
        return parseSetCookieHeader(setCookieHeaders).map((cookie) => ({
            name: cookie.name,
            value: cookie.value,
            path: cookie.path,
            domain: cookie.domain,
            expires: cookie.expires,
            httpOnly: cookie.httponly,
            secure: cookie.secure,
            sameSite: cookie.samesite
        }));
    } catch (e) {
        console.warn('Could not parse response cookies for HAR', setCookieHeaders);
        return [];
    }
}

export function generateHarRequest(
    request: HtkRequest,
    waitForDecoding: false,
    options: HarGenerationOptions
): ExtendedHarRequest;
export function generateHarRequest(
    request: HtkRequest,
    waitForDecoding: true,
    options: HarGenerationOptions
): ExtendedHarRequest | ObservablePromise<ExtendedHarRequest>;
export function generateHarRequest(
    request: HtkRequest,
    waitForDecoding: boolean,
    options: HarGenerationOptions
): ExtendedHarRequest | ObservablePromise<ExtendedHarRequest> {
    if (waitForDecoding && request.body.isPending()) {
        return observablePromise(request.body.waitForDecoding().then(() =>
            generateHarRequest(request, false, options)
        ));
    }

    const requestEntry = getHarRequestMetadata(request);

    if (request.body.isDecoded()) {
        if (options.droppedBodies?.has(request.body)) {
            requestEntry._requestBodyStatus = 'discarded:too-large';
            requestEntry.comment = `Body discarded during HAR generation: too large (${
                request.body.decodedData.byteLength
            } bytes)`;
        } else {
            try {
                requestEntry.postData = generateHarPostBody(
                    UTF8Decoder.decode(request.body.decodedData),
                    getHeaderValue(request.headers, 'content-type') || 'application/octet-stream'
                );
            } catch (e) {
                if (e instanceof TypeError) {
                    requestEntry._requestBodyStatus = 'discarded:not-representable';
                    requestEntry._content = {
                        text: bufferToString(request.body.decodedData, 'base64'),
                        size: request.body.decodedData.byteLength,
                        encoding: 'base64',
                    }
                } else {
                    throw e;
                }
            }
        }
    } else {
        requestEntry._requestBodyStatus = 'discarded:not-decodable';
    }

    return requestEntry;
}

export function getHarRequestMetadata(request: HtkRequest): ExtendedHarRequest {
    return {
        method: request.method,
        url: request.parsedUrl.toString(),
        httpVersion: `HTTP/${request.httpVersion || '1.1'}`,
        cookies: asHarRequestCookies(request.headers),
        headers: asHarHeaders(request.rawHeaders),
        ...(request.rawTrailers ? {
            _trailers: asHarHeaders(request.rawTrailers)
        } : {}),
        queryString: Array.from(request.parsedUrl.searchParams.entries()).map(
            ([paramKey, paramValue]) => ({
                name: paramKey,
                value: paramValue
            })
        ),
        headersSize: -1,
        bodySize: request.body.encodedByteLength
    };
}

type TextBody = {
    mimeType: string,
    text: string
};

type ParamBody = {
    mimeType: string,
    params: HarFormat.Param[]
}

function generateHarPostBody(body: string | false, mimeType: string): TextBody | ParamBody | undefined {
    if (!body) return;

    if (mimeType === 'application/x-www-form-urlencoded') {
        let parsedBody: querystring.ParsedUrlQuery | undefined;

        try {
            parsedBody = querystring.parse(body);
        } catch (e) {
            console.log('Failed to parse url encoded body', body);
        }

        if (parsedBody) {
            // URL encoded data - expose this explicitly
            return {
                mimeType,
                params: generateHarParamsFromParsedQuery(parsedBody),
                // The spec says we shouldn't export params & text at the same time, but Chrome & FF do,
                // it's required for full imports there in some cases, and it's useful to ensure we're
                // perfectly reproducing the original body format.
                text: body
            };
        } else {
            // URL encoded but not parseable so just use the raw data
            return {
                mimeType,
                text: body
            };
        }
    } else {
        // Not URL encoded, so just use the raw data
        return {
            mimeType,
            text: body
        };
    }
}

function generateHarParamsFromParsedQuery(query: querystring.ParsedUrlQuery): HarFormat.Param[] {
    const queryEntries = _.flatMap(Object.entries(query), ([key, value]): Array<[string, string]> => {
        if (_.isString(value)) return [[key, value]];
        else return value!.map((innerValue) => [
            key, innerValue
        ]);
    });

    return queryEntries.map(([key, value]) => ({
        name: key,
        value
    }));
}

async function generateHarResponse(
    exchange: HttpExchangeView,
    options: HarGenerationOptions
): Promise<ExtendedHarResponse> {
    const { response } = exchange;
    const entry = getHarResponseMetadata(exchange);
    if (!response || response === 'aborted') return entry;

    const decoded = await response.body.waitForDecoding();

    let responseContent: { text: string, encoding?: string } | { comment: string };
    let responseBodyStatus: ExtendedHarResponse['_responseBodyStatus'];
    try {
        if (!decoded) {
            responseBodyStatus = 'discarded:not-decodable';
            responseContent = {
                comment: 'Body discarded during HAR generation: could not be decoded'
            };
        } else if (options.droppedBodies?.has(response.body)) {
            responseBodyStatus = 'discarded:too-large';
            responseContent = {
                comment: `Body discarded during HAR generation: too large (${
                    decoded.byteLength
                } bytes)`
            };
        } else {
            // If body decodes as text, keep it as text
            responseContent = { text: UTF8Decoder.decode(decoded) };
        }
    } catch (e) {
        // If body doesn't decode as text, base64 encode it
        responseContent = {
            text: bufferToString(decoded!, 'base64'),
            encoding: 'base64'
        };
    }

    Object.assign(entry.content, responseContent, { size: decoded?.byteLength || 0 });
    if (responseBodyStatus) entry._responseBodyStatus = responseBodyStatus;
    return entry;
}

export function getHarResponseMetadata(exchange: HttpExchangeView): ExtendedHarResponse {
    const { request, response } = exchange;

    if (!response || response === 'aborted') {
        return {
            status: 0,
            statusText: "",
            httpVersion: "",
            headers: [],
            cookies: [],
            content: { size: 0, mimeType: "application/x-unknown" },
            redirectURL: "",
            headersSize: -1,
            bodySize: -1
        };
    }

    return {
        status: response.statusCode,
        statusText: response.statusMessage,
        httpVersion: `HTTP/${request.httpVersion || '1.1'}`,
        cookies: asHarResponseCookies(response.headers),
        headers: asHarHeaders(response.rawHeaders),
        content: {
            mimeType: getHeaderValue(response.headers, 'content-type') || 'application/octet-stream',
            size: 0
        },
        redirectURL: "",
        headersSize: -1,
        bodySize: response.body.encodedByteLength || 0
    };
}

function getSourcesAsHarPages(exchanges: HttpExchangeView[]): HarFormat.Page[] {
    const exchangesBySource = _.groupBy(exchanges, (e) =>
        e.request.source.summary
    );

    return _.map(exchangesBySource, (exchanges, source) => {
        const sourceStartTime = exchanges.reduce((earliest, e) =>
            Math.min(earliest, e.timingEvents.startTime ?? earliest), Date.now());

        return {
            id: source,
            title: source,
            startedDateTime: dateFns.format(sourceStartTime),
            pageTimings: {}
        }
    });
}

async function generateHarHttpEntry(
    exchange: HttpExchangeView,
    options: HarGenerationOptions
): Promise<HarEntry> {
    return {
        ...getHarEntryMetadata(exchange, generateHarMessages),
        request: await generateHarRequest(exchange.request, true, options),
        response: await generateHarResponse(exchange, options)
    };
}

export function getHarEntryMetadata<T>(exchange: HttpExchangeView, mapMessages: MapMessages<T>) {
    const { timingEvents } = exchange;

    const startTime = timingEvents.startTime ?? Date.now();

    const sendDuration = timingEvents.bodyReceivedTimestamp
        ? timingEvents.bodyReceivedTimestamp! - timingEvents.startTimestamp!
        : 0;
    const waitDuration = timingEvents.bodyReceivedTimestamp && timingEvents.headersSentTimestamp
        ? timingEvents.headersSentTimestamp - timingEvents.bodyReceivedTimestamp
        : 0;
    const receiveDuration = timingEvents.responseSentTimestamp
        ? timingEvents.responseSentTimestamp! - timingEvents.headersSentTimestamp!
        : 0;

    const endTimestamp = timingEvents.wsClosedTimestamp ??
        timingEvents.responseSentTimestamp ??
        timingEvents.abortedTimestamp;

    const totalDuration = endTimestamp
        ? endTimestamp - timingEvents.startTimestamp!
        : -1;

    return {
        pageref: exchange.request.source.summary,
        startedDateTime: dateFns.format(startTime),
        time: totalDuration,
        cache: {},
        timings: {
            blocked: -1,
            dns: -1,
            connect: -1,
            ssl: -1,
            // These can be negative when events overlap. E.g. if we mock a response we may
            // send the response before the request has been completed. In that case, we
            // just 0 the values for now, because these 3 are required >= 0 by the HAR spec
            // TODO: In future, more clearly express that.
            send: Math.max(sendDuration, 0),
            wait: Math.max(waitDuration, 0),
            receive: Math.max(receiveDuration, 0)
        },
        _pinned: exchange.pinned ? true as const : undefined,

        ...(exchange.isWebSocket() ? {
            _resourceType: 'websocket' as const,
            _webSocketMessages: mapMessages(exchange.messages, timingEvents),
            _webSocketClose: exchange.closeState && exchange.closeState !== 'aborted'
                ? {
                    code: exchange.closeState.closeCode,
                    reason: exchange.closeState.closeReason,
                    timestamp: timingEvents.wsClosedTimestamp
                        ? getHarEpochSeconds(timingEvents.wsClosedTimestamp, timingEvents)
                        : undefined
                }
                : exchange.closeState
        } : {})
    };
}

// The relative high-precision timestamp corresponding to an epoch time:
export interface HarTimeOrigin {
    startTime: number;
    startTimestamp: number;
}

const generateHarMessages: MapMessages<HarStreamMessage[]> = (messages, origin) =>
    messages.map(message => ({
        ...getHarMessageMetadata(message, origin),
        data: bufferToString(message.content, message.isBinary ? 'base64' : 'utf8')
    }));

export function getHarMessageMetadata(
    message: StreamMessage,
    timeOrigin: HarTimeOrigin
): Omit<HarStreamMessage, 'data'> {
    return {
        // Note that msg.direction is from the perspective of Mockttp, not the client.
        type: message.direction === 'sent'
                ? 'receive'
            : message.direction === 'received'
                ? 'send'
            : unreachableCheck(message.direction),

        opcode: message.isBinary ? 2 : 1,
        time: getHarEpochSeconds(message.timestamp, timeOrigin)
    };
}

// Timestamps are precise but relative, startTime is epoch-based but imprecise,
// and HAR stream message times are epoch seconds as a float.
function getHarEpochSeconds(timestamp: number, { startTime, startTimestamp }: HarTimeOrigin) {
    return (startTime + (timestamp - startTimestamp)) / 1000;
}

function parseHarStreamMessages(messages: HarStreamMessage[] | undefined, startTime: number) {
    return (messages ?? [])
        // Chrome also records connection failures here, as 'error' type messages.
        // We have no direct parallel, so we just drop them.
        .filter(message => message.type === 'send' || message.type === 'receive')
        .map(message => ({
            direction: message.type === 'send' ? 'received' as const : 'sent' as const,
            isBinary: message.opcode === 2,
            content: Buffer.from(message.data, message.opcode === 2 ? 'base64' : 'utf8'),
            eventTimestamp: (message.time * 1000) - startTime
        }));
}

function generateHarRawTunnel<T>(tunnel: RawTunnel, mapMessages: MapMessages<T>) {
    const { startTime, connectTimestamp, disconnectTimestamp } = tunnel.timingEvents;

    return {
        startedDateTime: dateFns.format(startTime),
        ...(!tunnel.isOpen() ? {
            time: disconnectTimestamp !== undefined
                ? disconnectTimestamp - connectTimestamp
                : -1
        } : {}),
        clientIPAddress: tunnel.remoteIpAddress,
        clientPort: tunnel.remotePort,
        hostname: tunnel.upstreamHostname,
        port: tunnel.upstreamPort,
        messages: mapMessages(tunnel.packets, { startTime, startTimestamp: connectTimestamp }),
        ...(tunnel.pinned ? { pinned: true as const } : {})
    };
}

// Selected connections are exported with all their streams, while selected streams are
// exported alone, within their parent connection:
function generateHarRTCConnections<T>(
    rtcEvents: Array<RTCConnection | RTCStream>,
    mapMessages: MapMessages<T>
) {
    const selectedEvents = new Set<RTCConnection | RTCStream>(rtcEvents);
    const connections = _.uniq(rtcEvents.map(e => e.isRTCConnection() ? e : e.rtcConnection));

    return connections.map((connection) => generateHarRTCConnection(
        connection,
        selectedEvents.has(connection)
            ? connection.streams
            : connection.streams.filter(stream => selectedEvents.has(stream)),
        mapMessages
    ));
}

function generateHarRTCConnection<T>(
    connection: RTCConnection,
    streams: RTCStream[],
    mapMessages: MapMessages<T>
) {
    const { connectionEvent, closeState, externalConnection } = connection;
    const { startTime, connectTimestamp } = connectionEvent.timingEvents;

    const timeOrigin = { startTime, startTimestamp: connectTimestamp };
    const asDateTime = (timestamp: number) =>
        dateFns.format(startTime + (timestamp - connectTimestamp));

    const disconnectTimestamp = closeState?.timingEvents.disconnectTimestamp;

    return {
        startedDateTime: dateFns.format(startTime),
        ...(closeState ? {
            time: disconnectTimestamp !== undefined
                ? disconnectTimestamp - connectTimestamp
                : -1
        } : {}),
        peerId: connectionEvent.peerId,
        metadata: connectionEvent.metadata,
        localSessionDescription: connectionEvent.localSessionDescription,
        remoteSessionDescription: connectionEvent.remoteSessionDescription,
        selectedLocalCandidate: connectionEvent.selectedLocalCandidate,
        selectedRemoteCandidate: connectionEvent.selectedRemoteCandidate,
        ...(externalConnection ? { externalConnection } : {}),
        dataChannels: streams
            .filter((stream): stream is RTCDataChannel => stream.isRTCDataChannel())
            .map((channel) => ({
                startedDateTime: asDateTime(channel.openEvent.eventTimestamp),
                ...(channel.closeState ? {
                    time: channel.closeState.eventTimestamp - channel.openEvent.eventTimestamp
                } : {}),
                channelId: channel.channelId,
                label: channel.label,
                protocol: channel.protocol,
                messages: mapMessages(channel.messages, timeOrigin),
                ...(channel.pinned ? { pinned: true as const } : {})
            })),
        mediaTracks: streams
            .filter((stream): stream is RTCMediaTrack => stream.isRTCMediaTrack())
            .map((track) => {
                // The model stores deltas, but Mockttp reports (and we export) running totals:
                let totalBytesSent = 0;
                let totalBytesReceived = 0;

                return {
                    startedDateTime: asDateTime(track.openEvent.eventTimestamp),
                    ...(track.closeState ? {
                        time: track.closeState.eventTimestamp - track.openEvent.eventTimestamp
                    } : {}),
                    mid: track.mid,
                    type: track.type,
                    direction: track.direction,
                    stats: track.stats.map((stat) => {
                        totalBytesSent += stat.sentDelta;
                        totalBytesReceived += stat.receivedDelta;
                        return {
                            time: getHarEpochSeconds(stat.timestamp, timeOrigin),
                            totalBytesSent,
                            totalBytesReceived
                        };
                    }),
                    ...(track.pinned ? { pinned: true as const } : {})
                };
            }),
        ...(connection.pinned ? { pinned: true as const } : {})
    };
}

function generateHarTlsError(event: FailedTlsConnection): HarTlsErrorEntry {
    const timingEvents = event.timingEvents ?? {};

    const startTime = 'startTime' in timingEvents
        ? timingEvents.startTime
        : new Date();

    const failureDuration = 'failureTimestamp' in timingEvents
        ? timingEvents.failureTimestamp - timingEvents.connectTimestamp
        : 0;

    return {
        startedDateTime: dateFns.format(startTime),
        time: failureDuration,
        cause: event.failureCause,
        hostname: event.upstreamHostname,
        clientIPAddress: event.remoteIpAddress,
        clientPort: event.remotePort,
        tlsMetadata: event.tlsMetadata
    };
}

export interface ParsedHar {
    events: QueuedEvent[];
    pinnedIds: string[];
};

const sumTimings = (
    timings: HarFormat.Timings,
    ...keys: Array<keyof HarFormat.Timings>
): number =>
    _.sumBy(keys, (k) => {
        const v = Number(timings[k]);
        if (!v || v < 0) return 0;
        else return v;
    });

export async function parseHar(harContents: unknown): Promise<ParsedHar> {
    const har = await HarValidator.har(cleanRawHarData(harContents)) as Har;

    const baseId = _.random(1_000_000) + '-';

    // Each traffic item's events, which must stay together & in order:
    const eventGroups: Array<{ startTime: number, events: QueuedEvent[] }> = [];
    const pinnedIds: string[] = []

    har.log.entries.forEach((entry, i) => {
        const id = baseId + i;
        const events: QueuedEvent[] = [];
        const isWebSocket = entry._resourceType === 'websocket';
        const wasAccepted = isWebSocket && entry.response.status === 101;
        // Missing for WebSockets still open at export time, and for
        // other tools' exports that don't record closes at all:
        const closeEvent = wasAccepted ? entry._webSocketClose : undefined;

        const timingEvents: TimingEvents = {
            startTime: dateFns.parse(entry.startedDateTime).getTime(),
            startTimestamp: 0,
            bodyReceivedTimestamp: sumTimings(entry.timings,
                'blocked',
                'dns',
                'connect',
                'send'
            ),
            headersSentTimestamp: sumTimings(entry.timings,
                'blocked',
                'dns',
                'connect',
                'send',
                'wait'
            )
        };

        Object.assign(timingEvents,
            entry.response.status !== 0
                ? { responseSentTimestamp: entry.time }
                : { abortedTimestamp: entry.time },

            wasAccepted
                ? { wsAcceptedTimestamp: timingEvents.headersSentTimestamp }
                : {},
            closeEvent === 'aborted'
                ? { abortedTimestamp: entry.time }
            : closeEvent
                ? { wsClosedTimestamp: entry.time }
            : {}
        );


        const request = parseHarRequest(id, entry.request, timingEvents);

        events.push({
            type: isWebSocket ? 'websocket-request' : 'request',
            event: request
        });

        if (entry.response.status !== 0) {
            events.push({
                type: wasAccepted ? 'websocket-accepted' : 'response',
                event: parseHarResponse(id, entry.response, timingEvents)
            });
        } else {
            events.push({ type: 'abort', event: request });
        }

        if (wasAccepted) {
            events.push(...parseHarStreamMessages(
                entry._webSocketMessages,
                timingEvents.startTime
            ).map(message => ({
                type: `websocket-message-${message.direction}` as const,
                event: {
                    ...message,
                    streamId: request.id,
                    timingEvents: timingEvents,
                    tags: []
                } satisfies InputWebSocketMessage
            })));

            if (closeEvent === 'aborted') {
                // N.b. WebSockets can abort _after_ the response event!
                events.push({ type: 'abort', event: request });
            } else if (closeEvent) {
                events.push({
                    type: 'websocket-close',
                    event: {
                        streamId: request.id,
                        closeCode: closeEvent.code,
                        closeReason: closeEvent.reason ?? "",
                        timingEvents: timingEvents,
                        tags: []
                    }
                });
            }
        }

        eventGroups.push({ startTime: timingEvents.startTime, events });
        if (entry._pinned) pinnedIds.push(id);
    });

    har.log._tlsErrors?.forEach((entry) => {
        const startTime = dateFns.parse(entry.startedDateTime).getTime();

        eventGroups.push({ startTime, events: [{
            type: 'tls-client-error',
            event: {
                failureCause: entry.cause,
                hostname: entry.hostname,
                remoteIpAddress: entry.clientIPAddress,
                remotePort: entry.clientPort,
                tlsMetadata: entry.tlsMetadata ?? {},
                tags: [],
                timingEvents: {
                    startTime,
                    connectTimestamp: 0,
                    failureTimestamp: entry.time
                }
            }
        }] });
    });

    har.log._rawTunnels?.forEach((tunnel, i) => {
        const id = `${baseId}tunnel-${i}`;
        const startTime = dateFns.parse(tunnel.startedDateTime).getTime();
        const events: QueuedEvent[] = [];

        const openEvent: InputRawPassthrough = {
            id,
            destination: { hostname: tunnel.hostname, port: tunnel.port },
            remoteIpAddress: tunnel.clientIPAddress,
            remotePort: tunnel.clientPort,
            tags: [],
            timingEvents: { startTime, connectTimestamp: 0 }
        };
        events.push({ type: 'raw-passthrough-opened', event: openEvent });

        events.push(...parseHarStreamMessages(tunnel.messages, startTime).map(message => ({
            type: 'raw-passthrough-data' as const,
            event: {
                id,
                direction: message.direction,
                content: message.content,
                eventTimestamp: message.eventTimestamp
            }
        })));

        if (tunnel.time !== undefined) {
            events.push({
                type: 'raw-passthrough-closed',
                event: {
                    ...openEvent,
                    timingEvents: {
                        startTime,
                        connectTimestamp: 0,
                        ...(tunnel.time >= 0 ? { disconnectTimestamp: tunnel.time } : {})
                    }
                }
            });
        }

        eventGroups.push({ startTime, events });
        if (tunnel.pinned) pinnedIds.push(id);
    });

    har.log._rtcConnections?.forEach((connection, i) => {
        const sessionId = `${baseId}rtc-${i}`;
        const startTime = dateFns.parse(connection.startedDateTime).getTime();
        const asTimestamp = (dateTime: string) => dateFns.parse(dateTime).getTime() - startTime;

        const timingEvents = { startTime, connectTimestamp: 0 };
        const connectionDetails = { peerId: connection.peerId, sessionId, timingEvents };

        const connectionEvents: QueuedEvent[] = [{
            type: 'peer-connected',
            event: {
                ...connectionDetails,
                metadata: connection.metadata,
                localSessionDescription: connection.localSessionDescription,
                remoteSessionDescription: connection.remoteSessionDescription,
                selectedLocalCandidate: connection.selectedLocalCandidate,
                selectedRemoteCandidate: connection.selectedRemoteCandidate
            }
        }];

        if (connection.externalConnection) {
            connectionEvents.push({
                type: 'external-peer-attached',
                event: { ...connectionDetails, externalConnection: connection.externalConnection }
            });
        }

        if (connection.time !== undefined) {
            connectionEvents.push({
                type: 'peer-disconnected',
                event: {
                    ...connectionDetails,
                    timingEvents: {
                        startTime,
                        connectTimestamp: 0,
                        ...(connection.time >= 0 ? { disconnectTimestamp: connection.time } : {})
                    }
                }
            });
        }

        eventGroups.push({ startTime, events: connectionEvents });
        if (connection.pinned) pinnedIds.push(sessionId);

        // Streams are separate items in the event list, added when they open. They must be
        // added after their connection, which the stable sort ensures for ties:
        const getStreamStartTime = (openTimestamp: number) => startTime + Math.max(openTimestamp, 0);
        connection.dataChannels.forEach((channel) => {
            const channelDetails = { ...connectionDetails, channelId: channel.channelId };
            const openTimestamp = asTimestamp(channel.startedDateTime);

            const events: QueuedEvent[] = [{
                type: 'data-channel-opened',
                event: {
                    ...channelDetails,
                    channelLabel: channel.label,
                    channelProtocol: channel.protocol,
                    eventTimestamp: openTimestamp
                }
            }];

            events.push(...parseHarStreamMessages(channel.messages, startTime).map((message) =>
                message.direction === 'sent'
                    ? {
                        type: 'data-channel-message-sent' as const,
                        event: { ...channelDetails, ...message, direction: 'sent' as const }
                    }
                    : {
                        type: 'data-channel-message-received' as const,
                        event: { ...channelDetails, ...message, direction: 'received' as const }
                    }
            ));

            if (channel.time !== undefined) {
                events.push({
                    type: 'data-channel-closed',
                    event: { ...channelDetails, eventTimestamp: openTimestamp + channel.time }
                });
            }

            eventGroups.push({ startTime: getStreamStartTime(openTimestamp), events });
            if (channel.pinned) pinnedIds.push(`${sessionId}:data:${channel.channelId}`);
        });

        connection.mediaTracks.forEach((track) => {
            const trackDetails = { ...connectionDetails, trackMid: track.mid };
            const openTimestamp = asTimestamp(track.startedDateTime);

            const events: QueuedEvent[] = [{
                type: 'media-track-opened',
                event: {
                    ...trackDetails,
                    trackType: track.type,
                    trackDirection: track.direction,
                    eventTimestamp: openTimestamp
                }
            }];

            events.push(...track.stats.map((stat) => ({
                type: 'media-track-stats' as const,
                event: {
                    ...trackDetails,
                    totalBytesSent: stat.totalBytesSent,
                    totalBytesReceived: stat.totalBytesReceived,
                    eventTimestamp: (stat.time * 1000) - startTime
                }
            })));

            if (track.time !== undefined) {
                events.push({
                    type: 'media-track-closed',
                    event: { ...trackDetails, eventTimestamp: openTimestamp + track.time }
                });
            }

            eventGroups.push({ startTime: getStreamStartTime(openTimestamp), events });
            if (track.pinned) pinnedIds.push(`${sessionId}:media:${track.mid}`);
        });
    });

    // The event list shows items in the order they're added, and the HAR spec doesn't
    // require any ordering, so we order all items by start time (stable, for ties):
    return {
        events: _(eventGroups)
            .sortBy(group => group.startTime)
            .flatMap(group => group.events)
            .value(),
        pinnedIds
    };
}

// Mutatively cleans & returns the HAR, to tidy up irrelevant but potentially
// problematic details & ensure we can parse it, if at all possible.
function cleanRawHarData(harContents: any) {
    const entries = harContents?.log?.entries ?? [];

    entries.forEach((entry: any) => {
        // Some HAR exports include invalid serverIPAddresses, which fail validation.
        // Somebody is wrong here, but we don't really care, we never use this data;
        // just drop it entirely instead.
        delete entry.serverIPAddress;

        // FF fails to write headersSize or writes null for req/res that has no headers.
        // We don't use it anyway - set it to -1 if it's missing
        if (entry.request) {
            entry.request.headersSize ??= -1;
            if (entry.request.postData) {
                // Charles sets this to null, but the spec requires a string
                entry.request.postData.mimeType ??= 'application/octet-stream';
            }

            // Cookie data is often messed up (Charles adds extra ""/null pairs, sets bad expires datastring format)
            // and it's optional and we don't use it, so it's better to drop it entirely.
            entry.request.cookies = [];
        }

        // Firefox fails to write timing data for some requests, e.g. requests blocked
        // by adblocker extensions: https://bugzilla.mozilla.org/show_bug.cgi?id=1716335
        if (entry.timings) {
            entry.timings.send ??= -1;
            entry.timings.wait ??= -1;
            entry.timings.receive ??= -1;
        }

        if (entry.response) {
            entry.response.redirectURL ??= ""; // Charles sets this to null, but the spec requires a string
            entry.response.headersSize ??= -1;

            if (entry.response.statusText == null) {
                // Charles omits the status message in some cases
                entry.response.statusText = getStatusMessage(entry.response.status);
            }

            if (entry.response.bodySize === null) {
                // Firefox sometimes sets bodySize to null, even when there is clearly a body being received.
                // Fall back to content-length if available, or use -1 if not.
                // We do want to use this where it's available so this is a bit annoying, but c'est la vie:
                // it's not super important data (just used to compare compression perf) and there's not much
                // we can do when the imported file contains invalid data like this.
                const contentLengthHeader = _.find(entry.response.headers || [],
                    ({ name }) => name.toLowerCase() === 'content-length'
                );
                if (contentLengthHeader) {
                    entry.response.bodySize = parseInt(contentLengthHeader.value, 10);
                } else {
                    entry.response.bodySize = -1;
                }
            }

            if (entry.response.content) {
                // Similarly, when there's no actual response some fields can be missing. Note that
                // 'content' is response only, but we don't use these fields anyway:
                entry.response.content.size ??= -1;
                entry.response.content.mimeType ??= 'application/octet-stream';
            }

            // Cookie data is often messed up (Charles adds extra ""/null pairs, expires datastring format is often wrong)
            // and it's optional and we don't use it, so it's better to drop it entirely.
            entry.response.cookies = [];
        }

        // We never use the 'cache' field, and it can be annoyingly invalid, so drop it.
        entry.cache = {};
    });

    const pages = harContents?.log?.pages ?? [];
    pages.forEach((page: HarFormat.Page) => {
        // FF doesn't give pages their (required) titles:
        if (page.title === undefined) page.title = page.id;

        // All timings fields are optional, but some sources provide 'null' values (instead of -1)
        // to mark missing data, which isn't valid. Fortunately, we never use this data, so we can
        // just drop it entirely:
        page.pageTimings = {};
    });

    return harContents;
}

export function parseHarRequest(
    id: string,
    request: ExtendedHarRequest,
    timingEvents: TimingEvents
): HarRequest {
    const parsedUrl = new URL(request.url);

    return {
        id,
        timingEvents,
        tags: [],
        matchedRuleId: false,
        httpVersion: parseHarHttpVersion(request.httpVersion, request.headers),
        protocol: request.url.split(':')[0],
        method: request.method,
        url: request.url,
        path: parsedUrl.pathname,
        // We need to promise it has a 'host' header (i.e. the headers are
        // legal for an HTTP request):
        headers: asHtkHeaders(request.headers) as Headers & { host: string },
        rawHeaders: request.headers.map(h => [h.name, h.value]),
        body: {
            decoded: request._content
                ? parseHarRequestContents(request._content)
                : parseHarPostData(request.postData),
            encodedLength: request.bodySize
        },
        rawTrailers: request._trailers?.map(t => [t.name, t.value]) ?? [],
        trailers: asHtkHeaders(request._trailers ?? []) as Trailers
    }
}

function parseHarHttpVersion(
    versionString: string | undefined,
    headers: HarFormat.Header[]
) {
    if (!versionString) {
        // Make a best guess:
        if (headers.some(({ name }) => name.startsWith(':'))) {
            return '2.0';
        } else {
            return '1.1';
        }
    }

    if (versionString === 'h3') return '3.0';

    const regexMatch = /^(HTTP\/)?([\d\.]+)$/i.exec(versionString);
    if (regexMatch) {
        return regexMatch[2];
    }

    throw TypeError(`Invalid HTTP version: ${versionString}`);
}

function parseHarText(text: string, encoding: BufferEncoding): Buffer {
    if (encoding === 'utf8' || encoding === 'utf-8') return stringToBuffer(text, 'utf8');
    if (encoding === 'base64') return stringToBuffer(text, 'base64');
    return Buffer.from(text, encoding);
}

function parseHarRequestContents(data: RequestContentData): Buffer {
    if (Buffer.isEncoding(data.encoding)) {
        return parseHarText(data.text, data.encoding);
    }

    throw TypeError("Invalid encoding");
}

function parseHarPostData(data: HarFormat.PostData | undefined): Buffer {
    if (data?.text) {
        // Prefer raw exported 'text' data, when available
        return stringToBuffer(data.text, 'utf8');
    } else if (data?.params) {
        // If only 'params' is available, stringify and use that.
        return stringToBuffer(
            // Go from array of key-value objects to object of key -> value array:
            querystring.stringify(_(data.params)
                .groupBy(({ name }) => name)
                .mapValues((params) => params.map(p => p.value || ''))
                .valueOf()
            )
        );
    } else {
        return stringToBuffer('');
    }
}

function parseHarResponse(
    id: string,
    response: ExtendedHarResponse,
    timingEvents: TimingEvents
): HarResponse {
    return {
        id,
        timingEvents,
        tags: [],
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: asHtkHeaders(response.headers),
        rawHeaders: response.headers.map(h => [h.name, h.value]),
        body: {
            decoded: parseHarText(
                response.content.text || '',
                response.content.encoding as BufferEncoding || 'utf8'
            ),
            encodedLength: (!response.bodySize || response.bodySize === -1)
                ? 0 // If bodySize is missing or inaccessible, just zero it
                : response.bodySize
        },
        rawTrailers: response._trailers?.map(t => [t.name, t.value]) ?? [],
        trailers: asHtkHeaders(response._trailers ?? []) as Trailers,
    }
}
