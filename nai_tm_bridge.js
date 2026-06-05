// ==UserScript==
// @name         NAI User Script Bridge
// @namespace    https://tampermonkey.net/
// @version      0.1.0
// @description  Experimental Tampermonkey <-> NovelAI user script bridge.
// @run-at       document-start
// @match        https://novelai.net/*
// @grant        none
// @sandbox      raw
// ==/UserScript==

(() => {
  "use strict";

  const INSTALL_KEY = "__nai_tm_bridge_v1__";

  if (window[INSTALL_KEY]) {
    console.warn("[NAI TM Bridge] Already installed.");
    return;
  }

  const DEBUG = false;

  const TM_SID = "tampermonkey";

  const TYPE_HANDSHAKE = "HANDSHAKE";
  const TYPE_MESSAGE = "MESSAGE";

  // NAI script wants to receive messages from Tampermonkey.
  const HANDSHAKE_IN = "NAI_SCRIPT:IN";

  // NAI script wants to send messages to Tampermonkey.
  const HANDSHAKE_OUT = "NAI_SCRIPT:OUT";

  const API_CALL = "apiCall";
  const INVOKE_CALLBACK = "invokeCallback";

  const METHOD_ON_MESSAGE = "messaging.onMessage";
  const METHOD_BROADCAST = "messaging.broadcast";

  let seq = 0;
  let workerSeq = 0;

  const inboundScripts = new Map();
  const outboundScripts = new Map();
  const listeners = new Map();
  const handshakeListeners = new Map();

  const workerState = new WeakMap();
  const knownWorkers = new Set();

  function log(...args) {
    if (DEBUG) console.log("[NAI TM Bridge]", ...args);
  }

  function warn(...args) {
    console.warn("[NAI TM Bridge]", ...args);
  }

  function isObject(value) {
    return value !== null && typeof value === "object";
  }

  function nextId(prefix) {
    seq += 1;
    return `${prefix}_${seq}`;
  }

  function getWorkerState(worker) {
    let state = workerState.get(worker);

    if (!state) {
      state = {
        id: ++workerSeq,
        callbacks: new Map(),
      };

      workerState.set(worker, state);
      knownWorkers.add(worker);
    }

    return state;
  }

  function moveWorkerCallbacks(fromWorker, toWorker, sid) {
    if (fromWorker === toWorker) {
      return { moved: 0, kept: 0 };
    }

    const fromState = getWorkerState(fromWorker);
    const toState = getWorkerState(toWorker);

    if (fromState.callbacks.size === 0) {
      return { moved: 0, kept: 0 };
    }

    const movedAt = Date.now();
    let moved = 0;
    let kept = 0;

    for (const [callbackName, callbackMeta] of fromState.callbacks) {
      if (toState.callbacks.has(callbackName)) {
        kept += 1;
      } else {
        toState.callbacks.set(callbackName, {
          ...callbackMeta,
          movedFromWorkerId: fromState.id,
          movedAt,
        });
        moved += 1;
      }

      fromState.callbacks.delete(callbackName);
    }

    log(`Moved callbacks for script "${sid}" from worker #${fromState.id} to worker #${toState.id}.`, {
      moved,
      kept,
    });

    return { moved, kept };
  }

  function rememberScript(map, sid, worker) {
    const existing = map.get(sid);

    if (existing && existing.worker !== worker) {
      const { moved, kept } = moveWorkerCallbacks(existing.worker, worker, sid);

      warn(`Script "${sid}" moved to a different worker. Replacing old entry.`, {
        movedCallbacks: moved,
        callbacksAlreadyOnNewWorker: kept,
      });
    }

    const script = {
      sid,
      worker,
      seenAt: Date.now(),
    };

    map.set(sid, script);

    log(`Registered script:`, sid, getWorkerState(worker));

    return script;
  }

  function normalizeDirection(direction) {
    if (direction === HANDSHAKE_IN || direction === "in" || direction === "incoming") {
      return "inbound";
    }

    if (direction === HANDSHAKE_OUT || direction === "out" || direction === "outgoing") {
      return "outbound";
    }

    return direction;
  }

  function filterValueMatches(filterValue, value, normalize = (item) => item) {
    if (filterValue === null || filterValue === undefined) return true;

    if (Array.isArray(filterValue)) {
      return filterValue.some((item) => normalize(item) === normalize(value));
    }

    return normalize(filterValue) === normalize(value);
  }

  function getFilterValue(filter, ...keys) {
    for (const key of keys) {
      if (!(key in filter)) continue;

      const value = filter[key];

      if (value === null || value === undefined) continue;
      if (Array.isArray(value) && value.length === 0) continue;

      return value;
    }

    return null;
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [value];
  }

  function getEventValue(event, eventKey) {
    if (typeof eventKey === "function") {
      return eventKey(event);
    }

    return event[eventKey];
  }

  function eventMatchesFilter(filter, event, rules) {
    if (!isObject(filter)) return true;

    for (const [name, rule] of Object.entries(rules)) {
      const filterKeys = asArray(
        rule.filterKeys ?? rule.filterKey ?? rule.keys ?? rule.key ?? name
      );
      const filterValue = getFilterValue(filter, ...filterKeys);

      if (filterValue === null || filterValue === undefined) {
        continue;
      }

      const eventValue = getEventValue(event, rule.eventKey ?? name);
      const matches = filterValueMatches(
        filterValue,
        eventValue,
        rule.normalize ?? ((item) => item)
      );
      const acceptMatch = rule.acceptMatch ?? true;

      if (matches !== acceptMatch) {
        return false;
      }
    }

    return true;
  }

  const COMMON_EVENT_FILTER_RULES = {
    channel: {
      filterKeys: ["channel", "channels"],
      eventKey: "channel",
      acceptMatch: true,
    },
    ignore: {
      filterKeys: [
        "ignore",
        "ignoredScriptId",
        "ignoredScriptIds",
        "ignoredSid",
        "ignoredSids",
      ],
      eventKey: "sid",
      acceptMatch: false,
    },
  };

  const HANDSHAKE_EVENT_FILTER_RULES = {
    script: {
      filterKeys: [
        "scriptId",
        "scriptIds",
        "sid",
        "sids",
        "only",
        "onlyListen",
        "listenOnly",
      ],
      eventKey: "sid",
      acceptMatch: true,
    },
    direction: {
      filterKeys: ["direction", "directions"],
      eventKey: "direction",
      normalize: normalizeDirection,
      acceptMatch: true,
    },
    ...COMMON_EVENT_FILTER_RULES,
  };

  const MESSAGE_EVENT_FILTER_RULES = {
    script: {
      filterKeys: [
        "scriptId",
        "scriptIds",
        "sid",
        "sids",
        "fromScriptId",
        "fromScriptIds",
        "only",
        "onlyListen",
        "listenOnly",
      ],
      eventKey: "sid",
      acceptMatch: true,
    },
    ...COMMON_EVENT_FILTER_RULES,
  };

  function handshakeMatchesFilter(listener, event) {
    return eventMatchesFilter(listener.filter, event, HANDSHAKE_EVENT_FILTER_RULES);
  }

  function messageMatchesFilter(listener, event) {
    return eventMatchesFilter(listener.filter, event, MESSAGE_EVENT_FILTER_RULES);
  }

  function normalizeListenerFilter(listener, filters = null) {
    if (isObject(filters)) return filters;
    if (!isObject(listener)) return null;
    if (isObject(listener.filter)) return listener.filter;

    const filter = {};

    const scriptFilter = getFilterValue(
      listener,
      "scriptId",
      "scriptIds",
      "sid",
      "sids",
      "fromScriptId",
      "fromScriptIds",
      "only",
      "onlyListen",
      "listenOnly"
    );

    if (scriptFilter !== null && scriptFilter !== undefined) {
      filter.scriptId = scriptFilter;
    }

    const channelFilter = getFilterValue(listener, "channel", "channels");

    if (channelFilter !== null && channelFilter !== undefined) {
      filter.channel = channelFilter;
    }

    const ignoreFilter = getFilterValue(
      listener,
      "ignore",
      "ignoredScriptId",
      "ignoredScriptIds",
      "ignoredSid",
      "ignoredSids"
    );

    if (ignoreFilter !== null && ignoreFilter !== undefined) {
      filter.ignore = ignoreFilter;
    }

    return Object.keys(filter).length ? filter : null;
  }

  function emitHandshakeListeners(script, meta = {}) {
    const handshake = script.direction === "inbound" ? HANDSHAKE_IN : HANDSHAKE_OUT;
    const event = {
      sid: script.sid,
      direction: script.direction,
      handshake,
      channel: meta.channel ?? null,
      worker: script.worker,
      workerId: getWorkerState(script.worker).id,
      seenAt: script.seenAt,
      raw: meta.raw ?? null,
    };

    for (const listener of handshakeListeners.values()) {
      if (!handshakeMatchesFilter(listener, event)) continue;

      try {
        listener.call(event);
      } catch (error) {
        console.error("[NAI TM Bridge] Handshake listener error:", error);
      }
    }
  }

  function registerCallback(worker, callbackName, filter) {
    const state = getWorkerState(worker);

    state.callbacks.set(callbackName, {
      callbackName,
      filter: isObject(filter) ? filter : null,
      registeredAt: Date.now(),
    });

    log(`Worker #${state.id} registered callback:`, callbackName, filter);
  }

  function callbackMatchesFilter(callbackMeta, options) {
    const filter = callbackMeta.filter;

    if (!isObject(filter)) return true;

    const channelFilter = getFilterValue(filter, "channel", "channels");

    if (!filterValueMatches(channelFilter, options.channel)) {
      return false;
    }

    const scriptFilter = getFilterValue(
      filter,
      "fromScriptId",
      "fromScriptIds",
      "scriptId",
      "scriptIds",
      "sid",
      "sids",
      "only",
      "onlyListen",
      "listenOnly"
    );

    if (!filterValueMatches(scriptFilter, options.fromScriptId)) {
      return false;
    }

    const ignoreFilter = getFilterValue(
      filter,
      "ignore",
      "ignoredScriptId",
      "ignoredScriptIds",
      "ignoredSid",
      "ignoredSids"
    );

    if (
      ignoreFilter !== null &&
      ignoreFilter !== undefined &&
      filterValueMatches(ignoreFilter, options.fromScriptId)
    ) {
      return false;
    }

    return true;
  }

  function makeNaiMessage(data, options = {}) {
    const message = {
      fromScriptId: options.fromScriptId ?? TM_SID,
      data,
      timestamp: Date.now(),
    };

    if (options.channel !== null && options.channel !== undefined) {
      message.channel = options.channel;
    }

    if (options.toScriptId !== null && options.toScriptId !== undefined) {
      message.toScriptId = options.toScriptId;
    }

    return message;
  }

  function makeInvokeCallbackMessage(callbackName, naiMessage) {
    return {
      id: nextId("msg_tm"),
      type: INVOKE_CALLBACK,
      payload: {
        callbackName,
        args: [naiMessage],
      },
    };
  }

  function invokeWorkerCallbacks(worker, bridgePacket, options = {}) {
    const state = getWorkerState(worker);
    const channel = options.channel ?? null;
    const senderSid = options.senderSid ?? TM_SID;
    let sent = 0;

    for (const callbackMeta of state.callbacks.values()) {
      if (
        !callbackMatchesFilter(callbackMeta, {
          channel,
          fromScriptId: senderSid,
        })
      ) {
        continue;
      }

      const naiMessage = makeNaiMessage(bridgePacket, {
        fromScriptId: senderSid,
        channel,
      });

      worker.postMessage(
        makeInvokeCallbackMessage(callbackMeta.callbackName, naiMessage)
      );

      sent += 1;
    }

    if (sent === 0) {
      warn(`No matching callbacks found for worker #${state.id}.`, {
        channel,
        bridgePacket,
      });
    }

    return sent;
  }

  function send(sid, payload, options = {}) {
    const script = inboundScripts.get(sid);

    if (!script) {
      warn(`Dropped message. Script "${sid}" has not handshaken with ${HANDSHAKE_IN}.`);
      return 0;
    }

    return invokeWorkerCallbacks(
      script.worker,
      {
        type: TYPE_MESSAGE,
        sid: options.senderSid ?? TM_SID,
        payload,
      },
      options
    );
  }

  function sendAll(payload, options = {}) {
    let sent = 0;

    for (const sid of inboundScripts.keys()) {
      sent += send(sid, payload, options);
    }

    return sent;
  }

  function emitToListeners(packet, meta) {
    const script = outboundScripts.get(packet.sid);
    const event = {
      sid: packet.sid,
      channel: meta.channel ?? null,
      worker: meta.worker,
      workerId: getWorkerState(meta.worker).id,
      payload: packet.payload,
      raw: packet,
    };

    for (const listener of listeners.values()) {
      if (!messageMatchesFilter(listener, event)) continue;

      try {
        listener.call(packet.payload, event);
      } catch (error) {
        console.error("[NAI TM Bridge] Listener error:", error);
      }
    }
  }

  function on(callback, filters = null) {
    if (typeof callback === "function") {
      const id = nextId("listener");

      listeners.set(id, {
        id,
        call: callback,
        filter: isObject(filters) ? filters : null,
      });

      return () => listeners.delete(id);
    }

    if (!isObject(callback) || typeof callback.call !== "function") {
      throw new TypeError("Bridge listener must be a function or { call() } object.");
    }

    const id = callback.id ?? nextId("listener");

    listeners.set(id, {
      id,
      call: callback.call,
      filter: normalizeListenerFilter(callback, filters),
    });

    return () => listeners.delete(id);
  }

  function off(id) {
    return listeners.delete(id) || handshakeListeners.delete(id);
  }

  function onHandshake(callback, filters = null) {
    if (typeof callback !== "function") {
      throw new TypeError("Bridge handshake listener callback must be a function.");
    }

    const id = nextId("handshakeListener");

    handshakeListeners.set(id, {
      id,
      call: callback,
      filter: isObject(filters) ? filters : null,
    });

    return () => handshakeListeners.delete(id);
  }

  function handleHandshake(worker, packet, channel = null) {
    const handshake = isObject(packet.payload) ? packet.payload.handshake : null;

    if (handshake === HANDSHAKE_IN) {
      const script = rememberScript(inboundScripts, packet.sid, worker);
      emitHandshakeListeners({ ...script, direction: "inbound" }, { channel, raw: packet });
      return true;
    }

    if (handshake === HANDSHAKE_OUT) {
      const script = rememberScript(outboundScripts, packet.sid, worker);
      emitHandshakeListeners({ ...script, direction: "outbound" }, { channel, raw: packet });
      return true;
    }

    return false;
  }

  function handleBroadcast(worker, data, channel) {
    if (!isObject(data)) return;
    if (typeof data.type !== "string") return;
    if (typeof data.sid !== "string") return;

    if (data.type === TYPE_HANDSHAKE) {
      handleHandshake(worker, data, channel ?? null);
      return;
    }

    if (data.type === TYPE_MESSAGE) {
      if (!outboundScripts.has(data.sid)) {
        log(`Ignored message from non-outbound script "${data.sid}".`, data);
        return;
      }

      emitToListeners(data, {
        worker,
        channel,
      });
    }
  }

  function handleApiCall(worker, message) {
    /*
    Expected shape:

    {
      type: "apiCall",
      payload: {
        method: "messaging.broadcast",
        args: [
          {
            type: "MESSAGE",
            sid: "my-nai-script",
            payload: {
              event: "generation-started"
            }
          },
          "generation-events"
        ]
      }
    }
  */

    if (!isObject(message)) return;
    if (message.type !== API_CALL) return;

    const payload = message.payload;

    if (!isObject(payload)) return;
    if (typeof payload.method !== "string") return;

    const args = Array.isArray(payload.args) ? payload.args : [];

    if (payload.method === METHOD_ON_MESSAGE) {
      const [callbackName, filter] = args;

      if (typeof callbackName === "string") {
        registerCallback(worker, callbackName, filter);
      }

      return;
    }

    if (payload.method === METHOD_BROADCAST) {
      const [data, channel] = args;
      handleBroadcast(worker, data, channel ?? null);
    }
  }

  function observeWorker(worker) {
    const state = getWorkerState(worker);

    worker.addEventListener("message", (event) => {
      handleApiCall(worker, event.data);
    });

    const nativePostMessage = worker.postMessage.bind(worker);

    worker.postMessage = function patchedPostMessage(message, ...rest) {
      log(`host -> worker #${state.id}`, message, rest);
      return nativePostMessage(message, ...rest);
    };
  }

  function listScripts(map) {
    return [...map.values()].map((script) => ({
      sid: script.sid,
      workerId: getWorkerState(script.worker).id,
      seenAt: script.seenAt,
    }));
  }

  function listCallbacks() {
    return [...knownWorkers].map((worker) => {
      const state = getWorkerState(worker);

      return {
        workerId: state.id,
        callbacks: [...state.callbacks.values()].map((callback) => {
          const listedCallback = {
            callbackName: callback.callbackName,
            filter: callback.filter,
            registeredAt: callback.registeredAt,
          };

          if (callback.movedFromWorkerId !== undefined) {
            listedCallback.movedFromWorkerId = callback.movedFromWorkerId;
          }

          if (callback.movedAt !== undefined) {
            listedCallback.movedAt = callback.movedAt;
          }

          return listedCallback;
        }),
      };
    });
  }

  function getState() {
    return {
      inboundScripts: listScripts(inboundScripts),
      outboundScripts: listScripts(outboundScripts),
      callbacks: listCallbacks(),
      listeners: [...listeners.keys()],
      handshakeListeners: [...handshakeListeners.keys()],
    };
  }

  const NativeWorker = window.Worker;

  window.Worker = new Proxy(NativeWorker, {
    construct(target, args, newTarget) {
      const worker = Reflect.construct(target, args, newTarget);
      observeWorker(worker);
      return worker;
    },
  });

  const bridge = {
    send,
    sendAll,
    on,
    onHandshake,
    off,
    getState,

    constants: {
      TM_SID,
      TYPE_HANDSHAKE,
      TYPE_MESSAGE,
      HANDSHAKE_IN,
      HANDSHAKE_OUT,
    },
  };

  Object.defineProperty(window, INSTALL_KEY, {
    value: bridge,
    configurable: true,
  });

  Object.defineProperty(window, "NAITMBridge", {
    value: bridge,
    configurable: true,
  });

  console.log("[NAI TM Bridge] Installed. Use window.NAITMBridge.");
})();