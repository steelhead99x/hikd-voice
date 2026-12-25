/**
 * An in-process MoQ relay for offline tests. Every broadcast one peer announces is copied to the
 * other connected peers, which is all the edge and GPU need from cdn.moq.pro.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as Moq from "@moq/net";
import { WebSocketServer, type WebSocket } from "ws";
import { waitForActive } from "../src/transport/moq-relay.ts";

interface Peer {
  serve: Moq.Origin.Producer;
  published: Map<Moq.Path.Valid, Moq.Broadcast.Consumer>;
}

export interface LocalRelay {
  url: string;
  readonly connections: number;
  /** Sever every connection without a closing handshake, as a network failure would. */
  drop(): void;
  close(): Promise<void>;
}

export async function startLocalRelay(): Promise<LocalRelay> {
  // The library's own server transport; @moq/net depends on it but does not re-export it.
  const { default: Session } = await import("@moq/qmux" as string) as {
    default: { accept(socket: WebSocket, options: { protocol: string }): WebTransport };
  };
  const peers = new Set<Peer>();
  const http = createServer();
  const wss = new WebSocketServer({
    server: http,
    handleProtocols: (offered) => [...offered].find((name) => name.endsWith("moq-lite-06")) ?? false,
  });

  const forward = (path: Moq.Path.Valid, source: Moq.Broadcast.Consumer, to: Peer) => {
    const broadcast = to.serve.createBroadcast(path);
    const track = broadcast.createTrack("media", { timescale: Moq.Time.Timescale.MILLI });
    broadcast.announce();
    void (async () => {
      const sub = source.track("media").subscribe({ priority: 0, maxAge: Moq.Time.Milli(30_000) });
      for (;;) {
        const group = await sub.recvGroup();
        if (!group) break;
        // Groups can arrive out of order. Keep their numbers, as a real relay does.
        const copy = new Moq.Group.Producer(group.sequence);
        track.writeGroup(copy);
        for (let frame = await group.readFrame(); frame; frame = await group.readFrame()) copy.writeFrame(frame);
        copy.close();
      }
    })().catch(() => {}).finally(() => {
      try { track.close(); broadcast.close(); } catch { /* the peer has gone */ }
    });
  };

  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    const peer: Peer = { serve: new Moq.Origin.Producer(), published: new Map() };
    const incoming = new Moq.Origin.Producer();
    ws.once("close", () => {
      peers.delete(peer);
      peer.serve.close();
      incoming.close();
    });
    void (async () => {
      const transport = Session.accept(ws, { protocol: ws.protocol });
      await transport.ready;
      await Moq.Connection.accept({ transport, url: new URL("http://localhost/"), publish: peer.serve.consume(), consume: incoming });
      for (const other of peers) for (const [path, source] of other.published) forward(path, source, peer);
      peers.add(peer);
      for await (const update of incoming.announced()) {
        if (update.kind === "retracted") {
          peer.published.delete(update.prefix);
          continue;
        }
        if (peer.published.has(update.prefix)) continue;
        const source = await waitForActive(incoming.request(update.prefix, { announced: true }), 1_000);
        peer.published.set(update.prefix, source);
        for (const other of peers) if (other !== peer) forward(update.prefix, source, other);
      }
    })().catch(() => {});
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const drop = () => { for (const ws of wss.clients) ws.terminate(); };
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/anon`,
    get connections() { return wss.clients.size; },
    drop,
    async close() {
      drop();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
