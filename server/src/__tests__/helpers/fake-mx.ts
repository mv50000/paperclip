// RK9-1288: scripted SMTP server on loopback for the mailbox probe tests. The
// tests must never connect to a real mail server.
import { createServer, type Socket } from "node:net";

export interface FakeMxScript {
  greeting?: string;
  /** Replies by command verb; `null` means "never answer". RCPT gets the bare address. */
  ehlo?: string | null;
  mailFrom?: string | null;
  rcpt?: (address: string) => string | null;
}

export interface FakeMx {
  port: number;
  /** Every command line received, over all connections. */
  commands: string[];
  connections: () => number;
  close: () => Promise<void>;
}

export async function startFakeMx(script: FakeMxScript = {}): Promise<FakeMx> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write(script.greeting ?? "220 mx.fake ESMTP\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const lines = buffer.split("\r\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        commands.push(line);
        let reply: string | null = "500 5.5.1 unexpected command";
        if (line.startsWith("EHLO ")) reply = script.ehlo === undefined ? "250-mx.fake\r\n250 PIPELINING" : script.ehlo;
        else if (line.startsWith("MAIL FROM:")) reply = script.mailFrom === undefined ? "250 2.1.0 OK" : script.mailFrom;
        else if (line.startsWith("RCPT TO:")) {
          reply = script.rcpt ? script.rcpt(line.slice("RCPT TO:<".length, -1)) : "250 2.1.5 OK";
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
          continue;
        }
        if (reply !== null) socket.write(`${reply}\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    commands,
    connections: () => connections,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
