import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isValidEndpointForPid } from "../scripts/install-host.mjs";

describe("IPC endpoint validation", () => {
  const baseDir = "/home/user/.omp/firefox";

  it("validates valid POSIX socket endpoint matching target PID", () => {
    const pid = 12345;
    const validEndpoint = path.resolve(baseDir, `${pid}.sock`);
    assert.equal(isValidEndpointForPid(pid, validEndpoint, baseDir, "linux"), true);
  });

  it("rejects mismatched PID socket endpoint", () => {
    const pid = 12345;
    const differentEndpoint = path.resolve(baseDir, "99999.sock");
    assert.equal(isValidEndpointForPid(pid, differentEndpoint, baseDir, "linux"), false);
  });

  it("rejects path traversal or socket outside base directory", () => {
    const pid = 12345;
    const traversalEndpoint = path.resolve(baseDir, "..", `${pid}.sock`);
    assert.equal(isValidEndpointForPid(pid, traversalEndpoint, baseDir, "linux"), false);

    const tmpEndpoint = path.resolve("/tmp", `${pid}.sock`);
    assert.equal(isValidEndpointForPid(pid, tmpEndpoint, baseDir, "linux"), false);
  });

  it("validates Windows named pipe endpoint format", () => {
    const pid = 12345;
    const validPipe = "\\\\.\\pipe\\omp-firefox-12345678-1234-1234-1234-123456789abc";
    assert.equal(isValidEndpointForPid(pid, validPipe, baseDir, "win32"), true);

    const invalidPipe = "\\\\.\\pipe\\other-service-pipe";
    assert.equal(isValidEndpointForPid(pid, invalidPipe, baseDir, "win32"), false);
  });
});

describe("file upload chunk invariant", () => {
  it("verifies UPLOAD_CHUNK_BYTES invariant from omp/index.ts", () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const indexPath = path.join(currentDir, "..", "omp", "index.ts");
    const content = fs.readFileSync(indexPath, "utf8");
    const match = content.match(/UPLOAD_CHUNK_BYTES\s*=\s*(\d[\d_]*)/);
    assert.ok(match, "UPLOAD_CHUNK_BYTES constant exists in omp/index.ts");

    const n = Number.parseInt(match[1].replace(/_/g, ""), 10);
    assert.equal(n % 3, 0, "UPLOAD_CHUNK_BYTES must be a multiple of 3 for clean base64 chunking");
    assert.ok(
      Math.ceil(n / 3) * 4 + 1024 < 1_000_000,
      "Base64 encoded chunk + JSON envelope must stay within Firefox 1MB native messaging limit"
    );
  });
});
const le = os.endianness() === "LE";

function encodeNativeFrame(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const header = Buffer.alloc(4);
  if (le) header.writeUInt32LE(body.length);
  else header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

async function* readNativeFrames(stream) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = le ? buffer.readUInt32LE() : buffer.readUInt32BE();
      if (buffer.length < length + 4) break;
      const frame = JSON.parse(buffer.subarray(4, length + 4));
      buffer = buffer.subarray(length + 4);
      yield frame;
    }
  }
}

async function nextValue(iterator, description) {
  let timer;
  try {
    const { value, done } = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No ${description} received`)), 2000);
      }),
    ]);
    assert.ok(!done, `${description} stream closed early`);
    return value;
  } finally {
    clearTimeout(timer);
  }
}

function readClientMessages(socket) {
  const lines = createInterface({ input: socket });
  const reader = lines[Symbol.asyncIterator]();
  return {
    nextMessage: async () => JSON.parse(await nextValue(reader, "client message")),
    close: () => lines.close(),
  };
}

async function exerciseHandoff(reader, sendNative, endpoint, first, firstReader) {
  const second = net.createConnection(endpoint);
  const secondReader = readClientMessages(second);
  const write = (socket, message) => socket.write(`${JSON.stringify(message)}\n`);
  try {
    const connection = new Promise((resolve, reject) => {
      second.once("connect", resolve);
      second.once("error", reject);
    });
    const label = `${"x".repeat(159)}😀`;
    const register = { id: 1, method: "registerSession", params: { label: ` ${label}🚀 ` } };
    write(second, register);
    await connection;

    const connected = await reader.nextMessage();
    assert.equal(connected.count, 2);
    assert.deepEqual(connected.sessions, []);
    const secondRegistration = await reader.nextMessage();
    assert.deepEqual(await secondReader.nextMessage(), { id: 1, ok: true });
    const [secondSession] = secondRegistration.sessions;
    assert.equal(secondSession.label, label);

    write(first, register);
    const firstRegistration = await reader.nextMessage();
    assert.deepEqual(await firstReader.nextMessage(), { id: 1, ok: true });
    const firstSession = firstRegistration.sessions.find(({ id }) => id !== secondSession.id);
    assert.equal(firstSession.label, label);

    const tab = { id: 38, title: "Keep unsaved form" };
    const handoff = { type: "tabHandoff", handoffId: 7, clientId: secondSession.id, tab };
    sendNative(handoff);
    assert.deepEqual(await secondReader.nextMessage(), { type: "tabHandoff", handoffId: 7, tab });
    const ack = { type: "tabHandoffResult", handoffId: 7, ok: true };
    write(first, { ...ack, clientId: secondSession.id });
    assert.deepEqual(await reader.nextMessage(), { ...ack, clientId: firstSession.id });
    write(second, ack);
    assert.deepEqual(await reader.nextMessage(), { ...ack, clientId: secondSession.id });

    second.end();
    const disconnected = await reader.nextMessage();
    assert.deepEqual(disconnected.sessions, [firstSession]);
    assert.deepEqual(disconnected.clientIds, [firstSession.id]);
    write(first, { id: 3, method: "snapshot", params: { tabId: 7 } });
    const query = await reader.nextMessage();
    sendNative({ type: "response", id: query.id, ok: false, code: "TAB_CLOSED", error: "closed" });
    assert.equal((await firstReader.nextMessage()).code, "TAB_CLOSED");
    sendNative(handoff);
    assert.deepEqual(await reader.nextMessage(), { ...ack, clientId: secondSession.id, ok: false });

    write(first, { ...register, id: 2 });
    await reader.nextMessage();
    assert.deepEqual(await firstReader.nextMessage(), { id: 2, ok: true }, "No handoff event leaked to the first client");
  } finally {
    secondReader.close();
    second.destroy();
  }
}

describe("host process IPC round-trip", () => {
  it("spawns host.mjs, receives clients frame for hello, routes socket round-trip, and shuts down on stdin end", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ipc-test-"));
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {}
    }
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const hostScript = path.resolve(currentDir, "..", "host", "host.mjs");

    const hostProc = spawn(process.execPath, [hostScript], {
      env: { ...process.env, OMP_FIREFOX_DIR: tmpDir },
      stdio: ["pipe", "pipe", "inherit"],
    });

    const frames = readNativeFrames(hostProc.stdout);
    const reader = { nextMessage: () => nextValue(frames, "native frame") };
    let socket;
    let socketReader;

    try {
      // 1. Send native-messaging hello frame
      hostProc.stdin.write(encodeNativeFrame({ type: "hello", version: "0.2.3" }));

      // 2. Expect host reply: { type: "clients", count: 0 }
      const helloReply = await reader.nextMessage();
      assert.deepEqual(helloReply, { type: "clients", count: 0, clientIds: [], sessions: [] });

      // 3. Wait for host to write metadata file and listen on socket
      const metaPath = path.join(tmpDir, `${hostProc.pid}.json`);
      let endpoint = null;
      for (let i = 0; i < 50; i++) {
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            if (meta?.endpoint) {
              endpoint = meta.endpoint;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(endpoint, `Host failed to write metadata with endpoint in ${tmpDir}`);

      // 4. Queue the first RPC without waiting for the host to report the new client.
      socket = net.createConnection(endpoint);
      socketReader = readClientMessages(socket);
      const connection = new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      socket.write(`${JSON.stringify({ id: 42, clientId: 999, method: "ping", params: {} })}\n`);
      await connection;

      const clientConnectMsg = await reader.nextMessage();
      assert.equal(clientConnectMsg.count, 1);
      assert.deepEqual(clientConnectMsg.sessions, []);

      // Host forwards to extension as a native message { type: "request", id: <seq>, method: "ping", params: {} }
      const extRequest = await reader.nextMessage();
      assert.equal(extRequest.type, "request");
      assert.equal(extRequest.method, "ping");
      assert.ok(extRequest.id > 0);
      assert.notEqual(extRequest.clientId, 999);
      assert.deepEqual(clientConnectMsg.clientIds, [extRequest.clientId]);

      // Extension replies to host via stdin: { type: "response", id: <seq>, ok: true, result: { version: "0.2.3" } }
      hostProc.stdin.write(
        encodeNativeFrame({
          type: "response",
          id: extRequest.id,
          ok: true,
          result: { version: "0.2.3" },
        })
      );

      // Socket client receives reply
      const rpcReply = await socketReader.nextMessage();
      assert.deepEqual(rpcReply, { id: 42, ok: true, result: { version: "0.2.3" } });

      await exerciseHandoff(reader, (msg) => hostProc.stdin.write(encodeNativeFrame(msg)), endpoint, socket, socketReader);

      // Cleanly close socket
      socket.end();
      // Host sends updated client count: count: 0
      const clientDisconnectMsg = await reader.nextMessage();
      assert.deepEqual(clientDisconnectMsg, { type: "clients", count: 0, clientIds: [], sessions: [] });

      // 6. Close host stdin -> triggers host shutdown
      hostProc.stdin.end();

      // Verify host process exits with 0
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill();
          reject(new Error("Host did not exit within timeout"));
        }, 5000);
        hostProc.on("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      socketReader?.close();
      socket?.destroy();
      if (hostProc.exitCode === null) {
        hostProc.kill();
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("spawns compiled Rust omp-firefox-host binary, receives clients frame for hello, routes socket round-trip, and shuts down on stdin end", async (t) => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const rustBinPath = path.resolve(currentDir, "..", "target", "debug", process.platform === "win32" ? "omp-firefox-host.exe" : "omp-firefox-host");
    if (!fs.existsSync(rustBinPath)) {
      return t.skip("Rust host binary not built");
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rust-ipc-test-"));
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {}
    }

    const hostProc = spawn(rustBinPath, [], {
      env: { ...process.env, OMP_FIREFOX_DIR: tmpDir },
      stdio: ["pipe", "pipe", "inherit"],
    });

    const frames = readNativeFrames(hostProc.stdout);
    const reader = { nextMessage: () => nextValue(frames, "native frame") };
    let clientSocket;
    let socketReader;

    try {
      // Send extension hello message
      const helloMsg = { type: "hello", version: "0.2.3", browserSession: "rust-session-uuid" };
      hostProc.stdin.write(encodeNativeFrame(helloMsg));

      // Extension should receive clients count frame
      const clientsFrame = await reader.nextMessage();
      assert.equal(clientsFrame.type, "clients");
      assert.equal(clientsFrame.count, 0);

      // Verify metadata file was created and contains browserSession and hostImpl: "rust"
      const metaPath = path.join(tmpDir, `${hostProc.pid}.json`);
      let meta;
      for (let i = 0; i < 50; i++) {
        if (fs.existsSync(metaPath)) {
          try {
            meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            if (meta.browserSession === "rust-session-uuid") break;
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(meta, "Metadata file exists");
      assert.equal(meta.pid, hostProc.pid);
      assert.equal(meta.hostImpl, "rust");
      assert.equal(meta.browserSession, "rust-session-uuid");

      // Send the first ping without waiting for the host to report the new client.
      clientSocket = net.connect(meta.endpoint);
      socketReader = readClientMessages(clientSocket);
      const connection = new Promise((resolve, reject) => {
        clientSocket.once("connect", resolve);
        clientSocket.once("error", reject);
      });
      clientSocket.write(`${JSON.stringify({ id: 101, method: "ping" })}\n`);
      await connection;

      const clientConnectedFrame = await reader.nextMessage();
      assert.equal(clientConnectedFrame.type, "clients");
      assert.equal(clientConnectedFrame.count, 1);

      const pingResp = await socketReader.nextMessage();
      assert.equal(pingResp.id, 101);
      assert.equal(pingResp.ok, true);
      assert.equal(pingResp.result.pid, hostProc.pid);
      assert.equal(pingResp.result.extensionBrowserSession, "rust-session-uuid");

      // Test RPC routing to extension and response back
      const rpcReqPromise = reader.nextMessage();
      clientSocket.write(`${JSON.stringify({ id: 202, method: "ping", params: {} })}\n`);
      const rpcReq = await rpcReqPromise;
      assert.equal(rpcReq.method, "ping");
      assert.deepEqual(clientConnectedFrame.clientIds, [rpcReq.clientId]);

      // Extension responds
      hostProc.stdin.write(encodeNativeFrame({ type: "response", id: rpcReq.id, ok: true, result: [{ id: 1, title: "Test" }] }));
      const rpcAnswer = await socketReader.nextMessage();
      assert.equal(rpcAnswer.id, 202);
      assert.equal(rpcAnswer.ok, true);
      assert.deepEqual(rpcAnswer.result, [{ id: 1, title: "Test" }]);

      await exerciseHandoff(reader, (msg) => hostProc.stdin.write(encodeNativeFrame(msg)), meta.endpoint, clientSocket, socketReader);

      clientSocket.destroy();
      hostProc.stdin.end();

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill();
          reject(new Error("Rust host did not exit within timeout"));
        }, 5000);
        hostProc.on("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      socketReader?.close();
      clientSocket?.destroy();
      if (hostProc.exitCode === null) {
        hostProc.kill();
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  });
});
