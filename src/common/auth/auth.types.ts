import type { DecodedIdToken } from 'firebase-admin/auth';

export interface AuthContext {
  token: DecodedIdToken;
  firebaseProject: string;
  /** Internal user UUID; null only on routes marked @AllowUnregistered. */
  userId: string | null;
  deviceId: string | null;
}

declare module 'express' {
  interface Request {
    auth?: AuthContext;
  }
}
