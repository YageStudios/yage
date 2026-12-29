import { expect, test } from "vitest";
import { ChunkHost } from "yage/streaming/host";
import { portTransport, memoryTransportPair } from "yage/streaming/transport";
import { encodeHello, encodeLimit, encodeDone } from "yage/streaming/protocol";
import { testModule } from "./fixture";

test.each(["upstream", "peer"])("polls the %s ring before checking whether it can tick", async role => {
  const channel = new MessageChannel();
  let posts = 0;
  const post = channel.port1.postMessage.bind(channel.port1);
  channel.port1.postMessage = ((...args: Parameters<typeof post>) => { posts++; return post(...args); }) as typeof post;
  const client = portTransport(channel.port1 as any, undefined, { batch: true, ring: true });
  const upstream = portTransport(channel.port2 as any);
  const host = new ChunkHost({ ...testModule({}), lockstep: 1 });
  if (role === "upstream") host.attach(upstream);
  else {
    const [page, link] = memoryTransportPair();
    host.attach(link);
    page.onMessage(() => {});
    page.send(encodeHello()); page.send(encodeLimit(100));
    host.addPeer(1, upstream);
  }
  client.onMessage(() => {});
  try {
    client.send(role === "upstream" ? encodeHello() : encodeDone(-1));
    for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0));
    if (role === "upstream") expect(host.tick()).toBe(false);
    else expect(host.tick()).toBe(true);
    const before = posts;
    for (let tick = 0; tick < 40; tick++) {
      client.send(role === "upstream" ? encodeLimit(tick + 1) : encodeDone(tick));
      await Promise.resolve();
      expect(host.tick()).toBe(true);
      expect(host.tickCount).toBe(tick + (role === "upstream" ? 1 : 2));
    }
    expect(posts - before).toBe(0);
  } finally {
    host.stop(); client.close?.(); upstream.close?.();
  }
});
