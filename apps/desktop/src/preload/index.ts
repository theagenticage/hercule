/**
 * Exposes the bridge to the renderer as `window.bridge`: one function per
 * channel of the IPC contract, and the platform the app runs on.
 *
 * The preload imports only types from the contract, so it loads no Effect and
 * stays one small file. The one thing it loads from the IPC folder is the
 * platform reader, which imports nothing. It checks nothing itself: main checks the sender and
 * decodes the request of every message, because the renderer is untrusted,
 * and main has encoded every payload it sends against the contract.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { Bridge } from "../ipc/bridge";
import { readDesktopPlatform } from "../ipc/platform/desktop-platform";
import type {
  EncodedIpcPayload,
  EncodedIpcRequest,
  EncodedIpcResponse,
  IpcReply,
  MainToRendererIpcChannelName,
  RendererToMainIpcChannelName,
} from "../ipc/contract";

/**
 * Sends one message to main on the channel `name` and returns main's
 * response. Fails with main's reason when main refuses the message.
 */
const invokeChannel = async <Name extends RendererToMainIpcChannelName>(
  name: Name,
  ...request: EncodedIpcRequest<Name> extends undefined ? [] : [EncodedIpcRequest<Name>]
): Promise<EncodedIpcResponse<Name>> => {
  const reply = (await ipcRenderer.invoke(name, ...request)) as IpcReply<EncodedIpcResponse<Name>>;
  if ("refusal" in reply) throw new Error(reply.refusal);
  return reply.response;
};

/**
 * Sends one message to main on the synchronous channel `name`, and blocks
 * the page until main replies. Returns main's response, and throws main's
 * reason when main refuses the message.
 */
const readChannelSynchronously = <Name extends RendererToMainIpcChannelName>(
  name: Name,
): EncodedIpcResponse<Name> => {
  const reply = ipcRenderer.sendSync(name) as IpcReply<EncodedIpcResponse<Name>>;
  if ("refusal" in reply) throw new Error(reply.refusal);
  return reply.response;
};

/**
 * Calls `listener` with the payload of each message main sends on the
 * channel `name`, and returns a function that removes the listener. The
 * listener never sees Electron's event object, whose `sender` would let the
 * page send anything.
 */
const subscribeToChannel = <Name extends MainToRendererIpcChannelName>(
  name: Name,
  listener: (payload: EncodedIpcPayload<Name>) => void,
): (() => void) => {
  const forwardPayload = (_event: IpcRendererEvent, payload: EncodedIpcPayload<Name>) => {
    listener(payload);
  };
  ipcRenderer.on(name, forwardPayload);
  return () => {
    ipcRenderer.removeListener(name, forwardPayload);
  };
};

const bridge: Bridge = {
  // A sandboxed preload has Electron's own `process`, with `platform`.
  platform: readDesktopPlatform(process.platform),
  // A sandboxed preload can read the environment. See `Bridge`.
  hiddenWindowDraws: process.env["XDG_SESSION_TYPE"] !== "wayland",
  controllerUrl: {
    read: () => invokeChannel("controllerUrl.read"),
    save: (url) => invokeChannel("controllerUrl.save", url),
  },
  token: {
    read: () => invokeChannel("token.read"),
    write: (token) => invokeChannel("token.write", token),
  },
  runnerIdentity: {
    read: (request) => invokeChannel("runnerIdentity.read", request),
  },
  firstScreen: {
    report: () => invokeChannel("firstScreen.report"),
  },
  goMenu: {
    set: (items) => invokeChannel("goMenu.set", items),
  },
  waiting: {
    set: (requests) => invokeChannel("waiting.set", requests),
  },
  urgentSignals: {
    set: (signals) => invokeChannel("urgentSignals.set", signals),
  },
  turnResults: {
    set: (results) => invokeChannel("turnResults.set", results),
  },
  localController: {
    find: () => invokeChannel("localController.find"),
    start: () => invokeChannel("localController.start"),
  },
  logsFolder: {
    show: () => invokeChannel("logsFolder.show"),
  },
  setupToken: {
    read: () => invokeChannel("setupToken.read"),
  },
  macUser: {
    read: () => invokeChannel("macUser.read"),
  },
  folder: {
    pick: () => invokeChannel("folder.pick"),
  },
  skillFolders: {
    pick: () => invokeChannel("skillFolders.pick"),
  },
  skillArchive: {
    build: (request) => invokeChannel("skillArchive.build", request),
  },
  firstRunProgress: {
    read: () => invokeChannel("firstRunProgress.read"),
    save: (progress) => invokeChannel("firstRunProgress.save", progress),
  },
  appearance: {
    read: () => readChannelSynchronously("appearance.read"),
    save: (appearance) => invokeChannel("appearance.save", appearance),
  },
  turnResultNotifications: {
    read: () => invokeChannel("turnResultNotifications.read"),
    save: (on) => invokeChannel("turnResultNotifications.save", on),
  },
  link: {
    open: (request) => invokeChannel("link.open", request),
  },
  signInReturn: {
    listen: () => invokeChannel("signInReturn.listen"),
    wait: (request) => invokeChannel("signInReturn.wait", request),
    cancel: (request) => invokeChannel("signInReturn.cancel", request),
  },
  menu: {
    onCommand: (listener) => subscribeToChannel("menu.command", listener),
  },
  destination: {
    onOpen: (listener) => subscribeToChannel("destination.open", listener),
  },
};

contextBridge.exposeInMainWorld("bridge", bridge);
