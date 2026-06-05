# Tampermonkey-NovelAI User Script Bridge Documentation

The bridge is an experimental Tampermonkey-to-NovelAI worker messaging bridge. It installs itself into the page at `document-start`, observes NovelAI-created `Worker` instances, and exposes a small browser-side API at:

```js
window.NAITMBridge
```

A secondary install key is also defined:

```js
window.__nai_tm_bridge_v1__
```

---

## What this bridge does

The bridge provides a way for Tampermonkey/page-side code to communicate with NovelAI user scripts running inside observed workers.

At a high level, it:

1. Patches `window.Worker` so newly created workers are observed.
2. Listens for worker messages that look like NovelAI API calls to receive broadcasts and register callbacks.
3. Tracks scripts that announce themselves through handshake packets.
4. Lets Tampermonkey send messages to one script or all inbound scripts.
5. Lets Tampermonkey listen for outbound messages from NovelAI scripts.
6. Exposes state inspection helpers for debugging.

---

## Runtime assumptions

This script is designed as a Tampermonkey userscript.

The metadata block currently targets NovelAI:

```js
// @match        https://novelai.net/*
```

It also runs early:

```js
// @run-at       document-start
```

That is important because the bridge must patch `window.Worker` before the target page creates the workers you want to observe.

The script uses:

```js
// @grant        none
// @sandbox      raw
```

This means it runs in the page context and can patch `window.Worker` directly.

---

## Core terminology

### Bridge

The browser-side object exposed as `window.NAITMBridge`.

### Script ID / `sid`

A string identifier used by a NovelAI-side script when sending handshakes or messages.

Example:

```js
"my-nai-script"
```

The bridge uses this ID to know where messages should be routed.

### Direction

The bridge tracks two script directions:

| Direction | Meaning |
|---|---|
| `inbound` | Tampermonkey → NovelAI |
| `outbound` | NovelAI → Tampermonkey |

### Channel

An optional routing value. Channels allow multiple message streams to share the same bridge without every listener receiving every message.

Example:

```js
"generation-events"
```

This helps control which listener(s) are emitted when receiving a message or handshake request.

### Callback

A worker-side function name registered through NovelAI's messaging API. When Tampermonkey sends a message to a script, the bridge invokes matching registered callbacks inside the worker.

## Tracking

The bridge tracks two types maps:
```
Script ID → Worker (injective)
Worker → Callback
```
The first one is used to determine the worker to use during message routing. The second map is used to determine what callbacks to call when a message is routed.

---

## Constants

The bridge exposes these constants at:

```js
window.NAITMBridge.constants
```

| Constant | Value | Purpose |
|---|---:|---|
| `TM_SID` | `"tampermonkey"` | Default sender ID for Tampermonkey-originated messages. |
| `TYPE_HANDSHAKE` | `"HANDSHAKE"` | Packet type used for script registration. |
| `TYPE_MESSAGE` | `"MESSAGE"` | Packet type used for normal messages. |
| `HANDSHAKE_IN` | `"NAI_SCRIPT:IN"` | Script wants to receive messages from Tampermonkey. |
| `HANDSHAKE_OUT` | `"NAI_SCRIPT:OUT"` | Script wants to send messages to Tampermonkey. |

Internal constants also used by the bridge:

| Constant | Value | Purpose |
|---|---:|---|
| `API_CALL` | `"apiCall"` | Worker message type expected by the bridge. |
| `INVOKE_CALLBACK` | `"invokeCallback"` | Message type used when invoking worker callbacks. |
| `METHOD_ON_MESSAGE` | `"messaging.onMessage"` | Method name used when a worker registers a callback. |
| `METHOD_BROADCAST` | `"messaging.broadcast"` | Method name used when a worker broadcasts handshakes or messages. |

---

## Public API

### `send(sid, payload, options?)`

Sends a message from Tampermonkey to one inbound NovelAI-side script.

```js
const sentCount = window.NAITMBridge.send("my-script", {
  hello: "world",
});
```

#### Parameters

| Parameter | Type | Required | Description |
|---|---|---:|---|
| `sid` | `string` | Yes | Target script ID. The script must have handshaken with `NAI_SCRIPT:IN`. |
| `payload` | `any` | Yes | Data to send to the target script. |
| `options` | `object` | No | Optional routing and sender metadata. |

#### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `channel` | `string \| null` | `null` | Optional channel attached to the delivered message. |
| `senderSid` | `string` | `"tampermonkey"` | Sender ID used in the generated bridge packet. |

#### Returns

A number: the count of worker callbacks that were invoked.

If the script ID has not registered as inbound, the message is dropped and `0` is returned.

#### Example

```js
const delivered = window.NAITMBridge.send(
  "my-nai-script",
  {
    command: "refresh",
  },
  {
    channel: "control",
  }
);

console.log("Callbacks invoked:", delivered);
```

---

### `sendAll(payload, options?)`

Sends a message to every known inbound NovelAI-side script.

```js
const delivered = window.NAITMBridge.sendAll({
  command: "ping",
});
```

#### Parameters

| Parameter | Type | Required | Description |
|---|---|---:|---|
| `payload` | `any` | Yes | Data to send to all inbound scripts. |
| `options` | `object` | No | Same options accepted by `send()`. |

#### Returns

A number: the total count of worker callbacks invoked across all inbound scripts.

#### Example

```js
window.NAITMBridge.sendAll(
  {
    command: "reload-config",
  },
  {
    channel: "control",
  }
);
```

---

### `on(callback, filters?)`

Registers a Tampermonkey-side listener for messages coming from outbound NovelAI-side scripts.

```js
const unsubscribe = window.NAITMBridge.on((payload, event) => {
  console.log("Received payload:", payload);
  console.log("Event metadata:", event);
});
```

#### Callback signature

```js
(payload, event) => void
```

| Argument | Description |
|---|---|
| `payload` | The message payload sent by the NovelAI-side script. |
| `event` | Metadata added by the bridge. |

#### Event shape

```js
{
  sid: "my-nai-script",
  channel: "optional-channel",
  worker: Worker,
  workerId: 1,
  payload: {},
  raw: {}
}
```

#### Filters

The optional `filters` object limits which messages the listener receives.

```js
const unsubscribe = window.NAITMBridge.on(
  (payload, event) => {
    console.log(payload, event);
  },
  {
    scriptId: "my-nai-script",
    channel: "generation-events",
  }
);
```

Supported filter keys are documented in [Listener filters](#listener-filters).

#### Returns

A function that removes the listener.

```js
const stop = window.NAITMBridge.on((payload) => {
  console.log(payload);
});

stop();
```

---

### `on(listenerObject, filters?)`

`on()` can also receive an object instead of a function.

```js
const stop = window.NAITMBridge.on({
  id: "my-listener",
  call(payload, event) {
    console.log(payload, event);
  },
  filter: {
    channel: "control",
  },
});
```

The object form is useful if you want a stable listener ID.

| Property | Type | Required | Description |
|---|---|---:|---|
| `id` | `string` | No | Stable listener ID. If omitted, the bridge generates one internally. |
| `call` | `function` | Yes | Listener function. |
| `filter` | `object` | No | Listener filter. |

When using the object form, filter values can be provided either through `listenerObject.filter` or through the second `filters` argument.

---

### `onHandshake(callback, filters?)`

Registers a listener for NovelAI-side script handshakes.

```js
const stop = window.NAITMBridge.
((event) => {
  console.log("Script registered:", event.sid, event.direction);
});
```

#### Callback signature

```js
(event) => void
```

#### Event shape

```js
{
  sid: "my-nai-script",
  direction: "inbound",
  handshake: "NAI_SCRIPT:IN",
  channel: null,
  worker: Worker,
  workerId: 1,
  seenAt: 1710000000000,
  raw: {}
}
```

#### Example

```js
window.NAITMBridge.onHandshake(
  (event) => {
    console.log("Inbound script ready:", event.sid);
  },
  {
    direction: "inbound",
  }
);
```

---

### `off(id)`

Removes a listener or handshake listener by ID.

```js
window.NAITMBridge.off("my-listener");
```

#### Parameters

| Parameter | Type | Required | Description |
|---|---|---:|---|
| `id` | `string` | Yes | Listener ID to remove. |

#### Returns

A boolean indicating whether anything was removed.

#### Note

If you registered a listener with a plain callback function, the bridge generates an internal ID and returns an unsubscribe function. In that case, prefer using the returned function:

```js
const stop = window.NAITMBridge.on((payload) => {
  console.log(payload);
});

stop();
```

Use `off(id)` when you supplied your own stable ID through the listener object form.

---

### `getState()`

Returns a snapshot of the bridge's current internal state.

```js
console.log(window.NAITMBridge.getState());
```

#### Returned shape

```js
{
  inboundScripts: [
    {
      sid: "my-script",
      direction: "inbound",
      workerId: 1,
      seenAt: 1710000000000
    }
  ],
  outboundScripts: [
    {
      sid: "my-script",
      direction: "outbound",
      workerId: 1,
      seenAt: 1710000000000
    }
  ],
  callbacks: [
    {
      workerId: 1,
      callbacks: [
        {
          callbackName: "callbackName",
          filter: null,
          registeredAt: 1710000000000
        }
      ]
    }
  ],
  listeners: ["listener_1"],
  handshakeListeners: ["handshakeListener_2"]
}
```

This is mainly useful for debugging.

---

## Listener filters

Filters are plain objects. Most filter fields support either a single value or an array of values.

Example:

```js
{
  scriptId: ["script-a", "script-b"],
  channel: "control",
  ignore: "script-b"
}
```

### Script filters

These fields match exactly one (or one of some) script ID(s). Can be a string or an array.

Supported aliases:

```js
scriptId
scriptIds
sid
sids
fromScriptId
fromScriptIds
only
onlyListen
listenOnly
```

For handshake listeners, `fromScriptId` and `fromScriptIds` are not used. For message listeners, they are supported aliases.

Example:

```js
window.NAITMBridge.on(
  (payload, event) => {
    console.log(payload);
  },
  {
    scriptId: "my-nai-script",
  }
);
```

### Direction filters

These fields match message direction:

```js
direction
directions
```

Accepted values include:

```js
"inbound"
"outbound"
"NAI_SCRIPT:IN"
"NAI_SCRIPT:OUT"
"in"
"out"
"incoming"
"outgoing"
```

The bridge normalizes these values before comparing. Only handshake listeners support these filters.

Example:

```js
window.NAITMBridge.onHandshake(
  (event) => {
    console.log(event);
  },
  {
    direction: "outbound",
  }
);
```

### Channel filters

These fields match exactly one (or one of some) channel(s). Can be a string or an array.

```js
channel
channels
```

Example:

```js
window.NAITMBridge.on(
  (payload) => {
    console.log(payload);
  },
  {
    channel: "generation-events",
  }
);
```

### Ignore filters

These fields exclude one or more script IDs:

```js
ignore
ignoredScriptId
ignoredScriptIds
ignoredSid
ignoredSids
```

Example:

```js
window.NAITMBridge.on(
  (payload, event) => {
    console.log(payload, event);
  },
  {
    ignore: "noisy-script",
  }
);
```

---

## Worker-side message contract

The bridge observes messages sent from workers to the page. It expects worker messages to use this envelope:

```js
{
  type: "apiCall",
  payload: {
    method: "messaging.broadcast",
    args: [data, channel]
  }
}
```

or:

```js
{
  type: "apiCall",
  payload: {
    method: "messaging.onMessage",
    args: [callbackName, filter]
  }
}
```

The exact way a NovelAI-side script emits these packets depends on the NovelAI script API being used. The bridge only cares about the resulting message shape.

---

## Handshake packets

A NovelAI-side script must handshake before the bridge will route messages for it.

### Inbound handshake

Use this when the NovelAI-side script wants to receive messages from Tampermonkey:

```js
{
  type: "HANDSHAKE",
  sid: "my-nai-script",
  payload: {
    handshake: "NAI_SCRIPT:IN"
  }
}
```

After this handshake, Tampermonkey can use:

```js
window.NAITMBridge.send("my-nai-script", payload);
```

### Outbound handshake

Use this when the NovelAI-side script wants to send messages to Tampermonkey:

```js
{
  type: "HANDSHAKE",
  sid: "my-nai-script",
  payload: {
    handshake: "NAI_SCRIPT:OUT"
  }
}
```

After this handshake, Tampermonkey listeners registered with `NAITMBridge.on()` can receive messages from the script.

### Full low-level broadcast envelope

The bridge receives handshakes through `messaging.broadcast`:

```js
{
  type: "apiCall",
  payload: {
    method: "messaging.broadcast",
    args: [
      {
        type: "HANDSHAKE",
        sid: "my-nai-script",
        payload: {
          handshake: "NAI_SCRIPT:IN"
        }
      },
      "optional-channel"
    ]
  }
}
```

---

## Outbound messages from NovelAI-side scripts

Once a script has handshaken with `NAI_SCRIPT:OUT`, it can send messages to Tampermonkey by broadcasting a message packet:

```js
{
  type: "MESSAGE",
  sid: "my-nai-script",
  payload: {
    event: "generation-started"
  }
}
```

Payload can contain anything as long as it's an object.

The bridge forwards the payload to matching `NAITMBridge.on()` listeners.

### Full low-level broadcast envelope

This is what the bridge expects to be able to get from the NAI script's worker message.

```js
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
```

### Tampermonkey listener example

```js
const stop = window.NAITMBridge.on(
  (payload, event) => {
    console.log("NovelAI event:", payload);
    console.log("From script:", event.sid);
    console.log("Channel:", event.channel);
  },
  {
    scriptId: "my-nai-script",
    channel: "generation-events",
  }
);
```

---

## Inbound messages to NovelAI-side scripts

For a NovelAI-side script to receive messages from Tampermonkey:

1. The worker must register a message callback.
2. The script must handshake with `NAI_SCRIPT:IN`.
3. Tampermonkey must call `NAITMBridge.send()` or `NAITMBridge.sendAll()`.

### Registering a callback

The bridge watches for callback registration packets:

```js
{
  type: "apiCall",
  payload: {
    method: "messaging.onMessage",
    args: [
      "myCallbackName",
      {
        channel: "control"
      }
    ]
  }
}
```

Then, if it's valid, it registers the `worker → callback data` mapping.

### Callback filters

A registered callback can include a filter.

Supported callback filter fields:

```js
channel
channels

fromScriptId
fromScriptIds
scriptId
scriptIds
sid
sids
only
onlyListen
listenOnly

ignore
ignoredScriptId
ignoredScriptIds
ignoredSid
ignoredSids
```

Practical callback filter example:

```js
{
  channel: "control",
  fromScriptId: "tampermonkey"
}
```

### Sending from Tampermonkey

```js
window.NAITMBridge.send(
  "my-nai-script",
  {
    command: "refresh",
  },
  {
    channel: "control",
  }
);
```

### Message delivered to the worker

The bridge invokes matching callbacks by posting a message to the worker:

```js
{
  id: "msg_tm_1",
  type: "invokeCallback",
  payload: {
    callbackName: "myCallbackName",
    args: [
      {
        fromScriptId: "tampermonkey",
        data: {
          type: "MESSAGE",
          sid: "tampermonkey",
          payload: {
            command: "refresh"
          }
        },
        timestamp: 1710000000000,
        channel: "control"
      }
    ]
  }
}
```

The exact callback execution behavior depends on the NovelAI-side runtime. As of the date this documentation was written, the script's callback would receive the event in the following shape

```js
{
  fromScriptId: "tampermonkey",
  data: {
    type: "MESSAGE",
    sid: "tampermonkey",
    payload: {
      command: "refresh"
    }
  },
  timestamp: 1710000000000,
  channel: "control"
}
```

---

## Example: listen for a script, then send it a message

```js
// TM-side
const stopHandshakeListener = window.NAITMBridge.onHandshake((event) => {
  window.NAITMBridge.send(
    event.sid,
    {
      command: "init",
    },
    {
      channel: "control",
    }
  );

  stopHandshakeListener();
}, { sid: "my-nai-script", direction: "inbound" });
```
And in the NAI-side user script you have to establish the handshake.
```ts
// NAI-side
api.v1.messaging.broadcast({
  type: "HANDSHAKE",
  sid: "my-nai-script",
  payload: {
    handshake: "NAI_SCRIPT:IN"
  }
});
```
Note that if you establish an outbound handshake or use another script id, the event won't fire since it doesn't pass the filters.

---

## Example: bridge request/response pattern

This is a possible pattern. Adapt the payload shape to your real script.

```js
// Tampermonkey Script
const bridge = window.NAITMBridge;

bridge.onHandshake((event) => {
  console.log("Inbound Handshake:", event);

  if(event.sid == "my-nai-script"){
    bridge.send("my-nai-script", {
      command: "ping",
    });
  }
}, { direction: "inbound" });

bridge.on((payload, event) => {
  console.log("Message:", payload, event);
});
```
```ts
// NAI User Script

// Register the callback before the inbound handshake to avoid timing issues
api.v1.messaging.onMessage(m => {
  if(m.data.sid !== "tampermonkey") return;
  api.v1.messaging.broadcast({
    type: "MESSAGE",
    sid: "my-nai-script",
    payload: {
      command: "pong"
    }
  });
});

api.v1.messaging.broadcast({
  type: "HANDSHAKE",
  sid: "my-nai-script",
  payload: {
    handshake: "NAI_SCRIPT:IN"
  }
});

api.v1.messaging.broadcast({
  type: "HANDSHAKE",
  sid: "my-nai-script",
  payload: {
    handshake: "NAI_SCRIPT:OUT"
  }
});
```

---

## Debugging

### Check whether the bridge installed

```js
Boolean(window.NAITMBridge)
```

Expected result:

```js
true
```

### Inspect registered scripts and callbacks

```js
window.NAITMBridge.getState()
```

Look for:

- `inboundScripts` if you want to use `send()` or `sendAll()`.
- `outboundScripts` if you want to receive messages with `on()`.
- `callbacks` if messages are not being delivered into a worker.
- `listeners` and `handshakeListeners` if page-side listeners are not firing.

### Common warnings

#### Already installed

```text
[NAI TM Bridge] Already installed.
```

The bridge detected an existing install under the internal install key and stopped.

#### Dropped message

```text
Dropped message. Script "..." has not handshaken with NAI_SCRIPT:IN.
```

You called `send()` before the target script registered as inbound.

#### No matching callbacks

```text
No matching callbacks found for worker #...
```

The target script is known, but no registered worker callbacks matched the send options and callback filters.

Possible causes:

- The worker did not register a callback with `messaging.onMessage`.
- The callback filter has the wrong `channel`.
- The callback filter has the wrong sender/script ID.
- The message was sent before callback registration completed.

---

## Known limitations and implementation notes

### Only newly created workers are observed

The bridge patches `window.Worker` at install time. Workers created before the patch are not observed.

This is why `@run-at document-start` matters.

### The bridge depends on NovelAI worker message shapes

The bridge expects worker messages to use `apiCall` envelopes with `messaging.broadcast` and `messaging.onMessage`.

If NovelAI changes those internal message shapes, the bridge may stop working and require being adjusted.

### Messages are not queued

If you call `send()` before a script handshakes with `NAI_SCRIPT:IN`, the message is dropped.

If a script handshakes before registering a callback, delivery may still fail until the callback is registered.

### Listener IDs

When registering with a plain function, use the unsubscribe function returned by `on()` or `onHandshake()`.

Use `off(id)` only when you supplied a stable listener ID yourself.


---

## Minimal integration checklist

For Tampermonkey/page-side code:

- Confirm `window.NAITMBridge` exists.
- Wait for an inbound handshake before calling `send()`.
- Register `on()` listeners before expecting outbound events.
- Use channels to avoid accidental cross-talk.
- Use `getState()` when routing does not work.

For NovelAI-side scripts:

- Register callbacks with `messaging.onMessage` if the script needs inbound messages.
- Broadcast `NAI_SCRIPT:IN` if the script receives messages from Tampermonkey.
- Broadcast `NAI_SCRIPT:OUT` if the script sends messages to Tampermonkey.
- Include a stable `sid` in every handshake and message packet.
- Keep payloads versioned if the schema may change.
