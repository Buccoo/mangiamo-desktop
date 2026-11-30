const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { once } = require("node:events");
const { askTerminalStatus, findArpAddress, isLocalDevice } = require("../electron-dist/remoteDeviceCheck.cjs");

const terminalId = "00123456";
// Protocol fixture bytes, independent from the Desktop encoder.
const statusRequest = Buffer.from("0230303132333435363073033a", "hex");
const ack = Buffer.from("06037a", "hex");
function statusFrame(tml) {
  const payload = Buffer.from(`\x02${tml}0s000000000030112615302\x03`, "ascii");
  return Buffer.concat([payload, Buffer.from([payload.reduce((check, byte) => check ^ byte, 0x7f)])]);
}

async function withTerminal(response, testProbe, chunked = false) {
  let request;
  const server = net.createServer((socket) => {
    socket.once("data", (input) => {
      request = input;
      socket.on("data", () => {});
      if (chunked) {
        socket.write(ack.subarray(0, 1));
        setImmediate(() => socket.write(Buffer.concat([ack.subarray(1), response])));
      } else {
        socket.write(response);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await testProbe(server.address().port);
    assert.deepEqual(request, statusRequest);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("matches the status of the exact terminal after a split ACK", async () => {
  await withTerminal(statusFrame(terminalId), async (port) => {
    assert.equal(await askTerminalStatus("127.0.0.1", port, terminalId, AbortSignal.timeout(1000)), "responded");
  }, true);
});

test("rejects valid frames from another terminal and invalid checksums", async () => {
  const invalid = statusFrame(terminalId);
  invalid[invalid.length - 1] ^= 1;
  for (const reply of [statusFrame("00123457"), invalid]) {
    await withTerminal(reply, async (port) => {
      assert.equal(await askTerminalStatus("127.0.0.1", port, terminalId, AbortSignal.timeout(1000)), "invalid_response");
    });
  }
});

test("an ACK alone does not prove terminal status", async () => {
  await withTerminal(ack, async (port) => {
    assert.equal(await askTerminalStatus("127.0.0.1", port, terminalId, AbortSignal.timeout(150)), "no_response");
  });
});

test("matches the pictured terminal by its MAC only and rejects off-link addresses", () => {
  const mac = "aa:bb:cc:dd:ee:ff";
  assert.equal(findArpAddress("  192.168.30.5       aa-bb-cc-dd-ee-ff     dynamic", mac), "192.168.30.5");
  assert.equal(findArpAddress("? (192.168.30.6) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]", mac), "192.168.30.6");
  assert.equal(findArpAddress("  192.168.30.5       aa-bb-cc-dd-ee-11     dynamic", mac), null);
  const interfaces = { eth: [{ family: "IPv4", internal: false, address: "192.168.30.10", netmask: "255.255.255.240" }] };
  assert.equal(isLocalDevice("192.168.30.5", interfaces), true);
  for (const ip of ["192.168.30.33", "192.168.30.0", "192.168.30.15", "192.168.30.10", "8.8.8.8"]) {
    assert.equal(isLocalDevice(ip, interfaces), false);
  }
});
