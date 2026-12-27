import type { Server as SocketIOServer } from "socket.io";

/*
 * The single Socket.IO server instance, so HTTP controllers (message and
 * conversation deletion) can broadcast through the same connection the
 * clients already hold.
 */

let ioInstance: SocketIOServer | null = null;

export const setIO = (io: SocketIOServer): void => {
  ioInstance = io;
};

/** null before the socket server is initialised (never in normal runs). */
export const getIO = (): SocketIOServer | null => ioInstance;

/** Every socket of a user joins this room (all of their devices). */
export const userRoom = (userId: string): string => `user:${userId}`;
