/**
 * The Windows process creation half: creates the process suspended,
 * enrolls it in its seam's job, then resumes it — so no vendor action
 * can run before membership is proven, and a failed enrollment
 * terminates the process unexecuted. Stdio rides named pipes owned
 * by this process.
 */

import { dlopen, FFIType, JSCallback, ptr } from "bun:ffi";
import net from "node:net";
import type { PassThrough } from "node:stream";
import {
  environmentBlock,
  NativeSpawnedProcess,
  quoteArg,
  resolveExecutable,
  spawnFailure,
} from "./windows-spawn.js";
import type {
  JobContainment,
  Os,
  SpawnProcessRequest,
  SpawnedProcess,
} from "./types.js";

/** A native handle as FFI passes it. */
type Handle = number | bigint;

/** `GENERIC_READ | GENERIC_WRITE` for a duplex named-pipe client handle. */
const GENERIC_READ_WRITE = 0xc000_0000;
/** `OPEN_EXISTING` for `CreateFileW`. */
const OPEN_EXISTING = 3;
/** `HANDLE_FLAG_INHERIT` for `SetHandleInformation`. */
const HANDLE_FLAG_INHERIT = 0x0000_0001;
/** `ProcThreadAttributeHandleList` for `UpdateProcThreadAttribute`. */
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x0002_0002;
/** `STARTF_USESTDHANDLES` in `STARTUPINFOW.dwFlags`. */
const STARTF_USESTDHANDLES = 0x0000_0100;
/** `CREATE_SUSPENDED`: the primary thread starts parked until resumed. */
const CREATE_SUSPENDED = 0x0000_0004;
/** `CREATE_NEW_PROCESS_GROUP`: a detached child gets its own group. */
const CREATE_NEW_PROCESS_GROUP = 0x0000_0200;
/** `CREATE_UNICODE_ENVIRONMENT`: the environment block is UTF-16. */
const CREATE_UNICODE_ENVIRONMENT = 0x0000_0400;
/** `CREATE_NO_WINDOW`: a hidden console the child's descendants inherit. */
const CREATE_NO_WINDOW = 0x0800_0000;
/** `EXTENDED_STARTUPINFO_PRESENT`: `STARTUPINFOEXW` carries attributes. */
const EXTENDED_STARTUPINFO_PRESENT = 0x0008_0000;
/** `INFINITE` for a wait registration. */
const INFINITE_MS = 0xffff_ffff;
/** `WT_EXECUTEONLYONCE` for `RegisterWaitForSingleObject`. */
const WT_EXECUTEONLYONCE = 0x0000_0008;

type SpawnFn<Args extends unknown[], Result = number> = (
  ...args: Args
) => Result;

/** The kernel32 spawn surface, bound once on first use. */
interface Kernel32Spawn {
  CreateFileW: SpawnFn<[Buffer, number, number, null, number, number, null]>;
  SetHandleInformation: SpawnFn<[Handle, number, number]>;
  InitializeProcThreadAttributeList: SpawnFn<
    [number | null, number, number, unknown]
  >;
  UpdateProcThreadAttribute: SpawnFn<
    [number, number, number, unknown, number, null, null]
  >;
  DeleteProcThreadAttributeList: SpawnFn<[number], void>;
  CreateProcessW: SpawnFn<
    [
      null,
      unknown,
      null,
      null,
      number,
      number,
      unknown,
      unknown,
      unknown,
      unknown,
    ]
  >;
  ResumeThread: SpawnFn<[Handle]>;
  TerminateProcess: SpawnFn<[Handle, number]>;
  WaitForSingleObject: SpawnFn<[Handle, number]>;
  GetExitCodeProcess: SpawnFn<[Handle, unknown]>;
  RegisterWaitForSingleObject: SpawnFn<
    [unknown, Handle, unknown, null, number, number]
  >;
  UnregisterWait: SpawnFn<[Handle]>;
  CloseHandle: SpawnFn<[Handle]>;
  GetLastError: SpawnFn<[]>;
}

let nativeSymbols: Kernel32Spawn | undefined;

/** kernel32's spawn calls, bound once on first use. */
function openSpawnSymbols(): Kernel32Spawn {
  const P = FFIType.ptr;
  const U = FFIType.u32;
  const I = FFIType.i32;
  const fn = (args: FFIType[], returns: FFIType = FFIType.i32) => ({
    args,
    returns,
  });
  return dlopen("kernel32.dll", {
    CreateFileW: fn([P, U, U, P, U, U, P], P),
    SetHandleInformation: fn([P, U, U]),
    InitializeProcThreadAttributeList: fn([P, U, U, P]),
    UpdateProcThreadAttribute: fn([P, P, P, P, P, P, P]),
    DeleteProcThreadAttributeList: fn([P], FFIType.void),
    CreateProcessW: fn([P, P, P, P, I, U, P, P, P, P]),
    ResumeThread: fn([P], U),
    TerminateProcess: fn([P, U]),
    WaitForSingleObject: fn([P, U], U),
    GetExitCodeProcess: fn([P, P]),
    RegisterWaitForSingleObject: fn([P, P, FFIType.function, P, U, U]),
    UnregisterWait: fn([P]),
    CloseHandle: fn([P]),
    GetLastError: fn([], U),
  }).symbols as unknown as Kernel32Spawn;
}

/** The native spawn surface, opened once. */
function nativeSpawnSymbols(): Kernel32Spawn {
  nativeSymbols ??= openSpawnSymbols();
  return nativeSymbols;
}

let nextPipeIndex = 0;

/** Creates a pipe server per name, recording sockets by index. */
function listenPipes(
  names: string[],
  servers: net.Server[],
  sockets: (net.Socket | undefined)[],
): void {
  names.forEach((name, index) => {
    const server = net.createServer((socket) => {
      sockets[index] = socket;
    });
    server.listen(name);
    servers.push(server);
  });
}

/** Connects a duplex client handle per pipe and makes it inheritable. */
function connectPipeClients(
  symbols: Kernel32Spawn,
  executable: string,
  names: string[],
  clientHandles: Handle[],
): void {
  for (const name of names) {
    const nameBuffer = Buffer.from(`${name}\0`, "utf16le");
    const handle = symbols.CreateFileW(
      nameBuffer,
      GENERIC_READ_WRITE,
      0,
      null,
      OPEN_EXISTING,
      0,
      null,
    );
    if (handle === 0) {
      throw spawnFailure(executable, symbols.GetLastError());
    }
    if (symbols.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 1) === 0) {
      throw new Error(
        `could not make the pipe for ${executable} inheritable (error ${symbols.GetLastError()})`,
      );
    }
    clientHandles.push(handle);
  }
}

/** Creates the process suspended and returns its handles and pid. */
function createSuspendedProcess(
  symbols: Kernel32Spawn,
  request: SpawnProcessRequest,
  resolved: ReturnType<typeof resolveExecutable>,
  clientHandles: Handle[],
): { processHandle: Handle; threadHandle: Handle; pid: number } {
  const sizeBuffer = new BigUint64Array(1);
  symbols.InitializeProcThreadAttributeList(null, 1, 0, ptr(sizeBuffer));
  const attributeList = new ArrayBuffer(Number(sizeBuffer[0]));
  if (
    symbols.InitializeProcThreadAttributeList(
      ptr(attributeList),
      1,
      0,
      ptr(sizeBuffer),
    ) === 0
  ) {
    throw new Error(
      `could not initialize the spawn attributes for ${request.executable} (error ${symbols.GetLastError()})`,
    );
  }
  const handleArray = new BigUint64Array(
    clientHandles.map((handle) => BigInt(handle)),
  );
  if (
    symbols.UpdateProcThreadAttribute(
      ptr(attributeList),
      0,
      PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      ptr(handleArray),
      handleArray.byteLength,
      null,
      null,
    ) === 0
  ) {
    symbols.DeleteProcThreadAttributeList(ptr(attributeList));
    throw new Error(
      `could not set the spawn handles for ${request.executable} (error ${symbols.GetLastError()})`,
    );
  }

  const startupInfo = new ArrayBuffer(112);
  const startupView = new DataView(startupInfo);
  startupView.setUint32(0, 112, true);
  startupView.setUint32(60, STARTF_USESTDHANDLES, true);
  startupView.setBigUint64(80, BigInt(clientHandles[0] ?? 0), true);
  startupView.setBigUint64(88, BigInt(clientHandles[1] ?? 0), true);
  startupView.setBigUint64(96, BigInt(clientHandles[2] ?? 0), true);
  startupView.setBigUint64(104, BigInt(ptr(attributeList)), true);

  const innerCommand = [resolved.file, ...request.args].map(quoteArg).join(" ");
  let commandLine = innerCommand;
  if (resolved.viaCmd) {
    const comspec = request.env.ComSpec ?? request.env.COMSPEC ?? "cmd.exe";
    commandLine = `${quoteArg(comspec)} /d /s /c ${quoteArg(innerCommand)}`;
  }
  const commandBuffer = Buffer.from(`${commandLine}\0`, "utf16le");
  const environment = environmentBlock(request.env);
  const cwdBuffer = Buffer.from(`${request.cwd}\0`, "utf16le");
  const processInformation = new ArrayBuffer(24);
  const flags =
    CREATE_SUSPENDED |
    CREATE_UNICODE_ENVIRONMENT |
    CREATE_NO_WINDOW |
    EXTENDED_STARTUPINFO_PRESENT |
    (request.detached ? CREATE_NEW_PROCESS_GROUP : 0);
  const created = symbols.CreateProcessW(
    null,
    ptr(commandBuffer),
    null,
    null,
    1,
    flags,
    ptr(environment),
    ptr(cwdBuffer),
    ptr(startupInfo),
    ptr(processInformation),
  );
  symbols.DeleteProcThreadAttributeList(ptr(attributeList));
  for (const handle of clientHandles) symbols.CloseHandle(handle);
  clientHandles.length = 0;
  if (created === 0) {
    throw spawnFailure(request.executable, symbols.GetLastError());
  }
  const infoView = new DataView(processInformation);
  return {
    processHandle: infoView.getBigUint64(0, true),
    threadHandle: infoView.getBigUint64(8, true),
    pid: infoView.getUint32(16, true),
  };
}

/** Registers a one-shot wait for process exit, reporting its exit code. */
function registerExitWait(
  symbols: Kernel32Spawn,
  executable: string,
  processHandle: Handle,
  onExit: (code: number) => void,
): { handle: Handle; callback: JSCallback } {
  const waitBuffer = new BigUint64Array(1);
  const callback = new JSCallback(
    (_context: unknown, _fired: number) => {
      const codeBuffer = new Uint32Array(1);
      symbols.GetExitCodeProcess(processHandle, ptr(codeBuffer));
      const code = codeBuffer[0] ?? 1;
      onExit(code);
    },
    {
      args: [FFIType.ptr, FFIType.i32],
      returns: FFIType.void,
      threadsafe: true,
    },
  );
  if (
    symbols.RegisterWaitForSingleObject(
      ptr(waitBuffer),
      processHandle,
      callback.ptr,
      null,
      INFINITE_MS,
      WT_EXECUTEONLYONCE,
    ) === 0
  ) {
    callback.close();
    throw new Error(
      `could not watch the exit of ${executable} (error ${symbols.GetLastError()})`,
    );
  }
  return { handle: waitBuffer[0] as Handle, callback };
}

/** Bridges the pipe sockets to the child's stdio streams. */
function bridgeStdio(
  child: NativeSpawnedProcess,
  servers: net.Server[],
  sockets: (net.Socket | undefined)[],
  onPipeError: (error: Error) => void,
  onStreamClosed: (index: number) => void,
): void {
  const wireSocket = (
    index: number,
    stream: PassThrough,
    onClosed: () => void,
  ): void => {
    const attach = (socket: net.Socket): void => {
      socket.on("data", (chunk: Buffer) => {
        stream.write(chunk);
      });
      socket.on("end", () => {
        stream.end();
      });
      socket.on("error", (error: Error) => {
        stream.destroy();
        onPipeError(error);
      });
      socket.on("close", () => {
        stream.end();
        onClosed();
      });
    };
    const connected = sockets[index];
    if (connected !== undefined) attach(connected);
    else servers[index]?.once("connection", attach);
  };
  const attachStdin = (socket: net.Socket): void => {
    child.stdin.pipe(socket);
    socket.on("error", () => {
      child.stdin.destroy();
    });
    socket.on("close", () => {
      child.stdin.destroy();
    });
  };
  const connectedStdin = sockets[0];
  if (connectedStdin !== undefined) attachStdin(connectedStdin);
  else servers[0]?.once("connection", attachStdin);
  wireSocket(1, child.stdout, () => onStreamClosed(1));
  wireSocket(2, child.stderr, () => onStreamClosed(2));
  child.stdin.on("error", () => {
    sockets[0]?.destroy();
  });
}

/**
 * Creates `request` suspended, enrolls it in `job` when given, then resumes
 * it. A failed enrollment terminates the suspended process unexecuted and
 * throws the enrollment error; a failed creation throws naming the failure.
 * No process is left running on any failure path.
 */
function spawnWindowsProcess(
  symbols: Kernel32Spawn,
  request: SpawnProcessRequest,
  job?: JobContainment,
): SpawnedProcess {
  const resolved = resolveExecutable(request.executable, request.env);
  const base = `sf-seam-${process.pid}-${nextPipeIndex++}`;
  const names = ["in", "out", "err"].map(
    (stream) => `\\\\.\\pipe\\${base}-${stream}`,
  );
  const servers: net.Server[] = [];
  const sockets: (net.Socket | undefined)[] = [];
  const clientHandles: Handle[] = [];
  let processHandle: Handle | undefined;
  let threadHandle: Handle | undefined;
  let waitHandle: Handle | undefined;
  let waitCallback: JSCallback | undefined;

  const destroyPipes = (): void => {
    for (const socket of sockets) socket?.destroy();
    for (const server of servers) server.close();
  };
  const failSuspended = (process: Handle): void => {
    symbols.TerminateProcess(process, 1);
    symbols.WaitForSingleObject(process, 5_000);
  };

  let child: NativeSpawnedProcess;
  try {
    listenPipes(names, servers, sockets);
    connectPipeClients(symbols, request.executable, names, clientHandles);

    const createdProcess = createSuspendedProcess(
      symbols,
      request,
      resolved,
      clientHandles,
    );
    processHandle = createdProcess.processHandle;
    threadHandle = createdProcess.threadHandle;

    if (job !== undefined) {
      try {
        job.enrollProcess(processHandle);
      } catch (error) {
        failSuspended(processHandle);
        throw error instanceof Error ? error : new Error(String(error));
      }
    }

    child = new NativeSpawnedProcess(createdProcess.pid, () =>
      processHandle !== undefined
        ? symbols.TerminateProcess(processHandle, 1) !== 0
        : false,
    );

    let exitCode: number | undefined;
    let exited = false;
    let stdoutClosed = false;
    let stderrClosed = false;
    let notifiedError = false;
    const maybeClose = (): void => {
      if (!exited || !stdoutClosed || !stderrClosed) return;
      child.notifyClose(exitCode ?? 1);
      if (waitHandle !== undefined) symbols.UnregisterWait(waitHandle);
      waitCallback?.close();
      if (processHandle !== undefined) symbols.CloseHandle(processHandle);
      if (threadHandle !== undefined) symbols.CloseHandle(threadHandle);
      destroyPipes();
    };
    const notifyPipeError = (error: Error): void => {
      if (notifiedError) return;
      notifiedError = true;
      child.notifyError(error);
    };

    try {
      const wait = registerExitWait(
        symbols,
        request.executable,
        processHandle,
        (code) => {
          exitCode = code;
          exited = true;
          child.notifyExit(code);
          maybeClose();
        },
      );
      waitHandle = wait.handle;
      waitCallback = wait.callback;
    } catch (error) {
      failSuspended(processHandle);
      throw error;
    }

    bridgeStdio(child, servers, sockets, notifyPipeError, (index) => {
      if (index === 1) stdoutClosed = true;
      else stderrClosed = true;
      maybeClose();
    });
    if (symbols.ResumeThread(threadHandle) === 0xffff_ffff) {
      const error = new Error(
        `could not resume ${request.executable} (error ${symbols.GetLastError()})`,
      );
      failSuspended(processHandle);
      throw error;
    }
    symbols.CloseHandle(threadHandle);
    threadHandle = undefined;
    return child;
  } catch (error) {
    if (waitHandle !== undefined) symbols.UnregisterWait(waitHandle);
    waitCallback?.close();
    if (processHandle !== undefined) {
      symbols.WaitForSingleObject(processHandle, 5_000);
      symbols.CloseHandle(processHandle);
    }
    if (threadHandle !== undefined) symbols.CloseHandle(threadHandle);
    for (const handle of clientHandles) symbols.CloseHandle(handle);
    destroyPipes();
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/** The Windows driver's suspended spawn. */
export function windowsSpawnApi(): Pick<Os, "spawnProcess"> {
  return {
    spawnProcess: (request, job) =>
      spawnWindowsProcess(nativeSpawnSymbols(), request, job),
  };
}
