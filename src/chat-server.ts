import type * as Party from "partykit/server";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface ChatMessage {
  id: string;
  userId: string;
  nickname: string;
  text: string;
  timestamp: number;
}

type ClientMessage =
  | { type: "send"; text: string }
  | { type: "set_nickname"; nickname: string };

type ServerMessage =
  | { type: "history"; messages: ChatMessage[] }
  | { type: "message"; message: ChatMessage }
  | {
      type: "user_joined";
      userId: string;
      nickname: string;
      onlineCount: number;
    }
  | { type: "user_left"; userId: string; onlineCount: number }
  | { type: "online_users"; users: { userId: string; nickname: string }[] }
  | { type: "error"; message: string };

const MAX_HISTORY = 50;
const MAX_MESSAGE_LENGTH = 280;

// ---------------------------------------------------------------------------
// Chat Server — uses STX address as identity (no JWT needed)
// ---------------------------------------------------------------------------
export default class ChatServer implements Party.Server {
  messages: ChatMessage[] = [];
  users: Map<string, { connectionIds: Set<string>; nickname: string }> =
    new Map();

  constructor(readonly room: Party.Room) {}

  // -------------------------------------------------------
  // AUTH — validate STX address from query params
  // -------------------------------------------------------
  static async onBeforeConnect(
    request: Party.Request,
    _lobby: Party.Lobby
  ): Promise<Party.Request | Response> {
    const url = new URL(request.url);
    const address = url.searchParams.get("address");

    if (!address) {
      return new Response("Missing address", { status: 401 });
    }

    // Basic STX address validation
    if (
      !address.startsWith("SP") &&
      !address.startsWith("SM") &&
      !address.startsWith("ST") &&
      !address.startsWith("SN")
    ) {
      return new Response("Invalid STX address", { status: 401 });
    }

    request.headers.set("X-User-ID", address);
    return request;
  }

  // -------------------------------------------------------
  // CONNECTION
  // -------------------------------------------------------
  async onConnect(connection: Party.Connection, ctx: Party.ConnectionContext) {
    const userId = ctx.request.headers.get("X-User-ID");
    if (!userId) {
      connection.send(
        JSON.stringify({ type: "error", message: "No user ID" })
      );
      connection.close();
      return;
    }

    const existing = this.users.get(userId);
    if (existing) {
      existing.connectionIds.add(connection.id);
    } else {
      const nickname = await this.resolveNickname(userId);
      const userData = {
        connectionIds: new Set([connection.id]),
        nickname,
      };
      this.users.set(userId, userData);

      const joinMsg: ServerMessage = {
        type: "user_joined",
        userId,
        nickname,
        onlineCount: this.users.size,
      };
      this.room.broadcast(JSON.stringify(joinMsg), [connection.id]);
    }

    // Send chat history
    connection.send(
      JSON.stringify({ type: "history", messages: this.messages })
    );

    // Send online users list
    const onlineList: { userId: string; nickname: string }[] = [];
    for (const [uid, data] of this.users) {
      onlineList.push({ userId: uid, nickname: data.nickname });
    }
    connection.send(
      JSON.stringify({ type: "online_users", users: onlineList })
    );
  }

  // -------------------------------------------------------
  // MESSAGES
  // -------------------------------------------------------
  onMessage(message: string, sender: Party.Connection) {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    const userId = this.findUserId(sender.id);
    if (!userId) return;
    const userData = this.users.get(userId);
    if (!userData) return;

    switch (msg.type) {
      case "send": {
        const text = msg.text?.trim();
        if (!text || text.length > MAX_MESSAGE_LENGTH) return;

        const chatMsg: ChatMessage = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          userId,
          nickname: userData.nickname,
          text,
          timestamp: Date.now(),
        };

        this.messages.push(chatMsg);
        if (this.messages.length > MAX_HISTORY) {
          this.messages = this.messages.slice(-MAX_HISTORY);
        }

        this.room.broadcast(
          JSON.stringify({ type: "message", message: chatMsg })
        );
        break;
      }
      case "set_nickname": {
        const nickname = msg.nickname?.trim();
        if (nickname) {
          userData.nickname = nickname;
        }
        break;
      }
    }
  }

  // -------------------------------------------------------
  // DISCONNECT
  // -------------------------------------------------------
  onClose(connection: Party.Connection) {
    const userId = this.findUserId(connection.id);
    if (!userId) return;

    const userData = this.users.get(userId);
    if (!userData) return;

    userData.connectionIds.delete(connection.id);

    if (userData.connectionIds.size === 0) {
      this.users.delete(userId);

      const leaveMsg: ServerMessage = {
        type: "user_left",
        userId,
        onlineCount: this.users.size,
      };
      this.room.broadcast(JSON.stringify(leaveMsg));
    }
  }

  // -------------------------------------------------------
  // Helpers
  // -------------------------------------------------------
  private findUserId(connectionId: string): string | null {
    for (const [userId, data] of this.users) {
      if (data.connectionIds.has(connectionId)) return userId;
    }
    return null;
  }

  private async resolveNickname(address: string): Promise<string> {
    // Try BNS V2 reverse lookup via Hiro API
    try {
      const res = await fetch(
        `https://api.hiro.so/v1/addresses/stacks/${address}`
      );
      if (res.ok) {
        const data = await res.json();
        if (data.names && data.names.length > 0) {
          return data.names[0]; // e.g. "rapha.btc"
        }
      }
    } catch {
      // Fall through to truncated address
    }

    // Fallback: truncated address
    return `${address.slice(0, 5)}...${address.slice(-4)}`;
  }
}

ChatServer satisfies Party.Worker;
