import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { applicationDefault, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

/** Verifies Firebase ID tokens (signature, issuer, audience, expiry, revocation). */
@Injectable()
export class FirebaseService {
  private readonly logger = new Logger(FirebaseService.name);
  private readonly app: App;
  readonly projectId: string;
  /**
   * Checking whether a token was revoked calls Firebase with a service account.
   * Always on in production; in local development without credentials it is
   * skipped (signatures, issuer, audience and expiry are still verified).
   */
  private readonly checkRevoked: boolean;

  constructor(config: ConfigService) {
    this.projectId = config.getOrThrow<string>('FIREBASE_PROJECT_ID');
    const production = config.get<string>('NODE_ENV') === 'production';
    const credentials = Boolean(config.get<string>('GOOGLE_APPLICATION_CREDENTIALS'));
    this.checkRevoked = production || credentials;
    this.app =
      getApps()[0] ??
      initializeApp(this.checkRevoked ? { credential: applicationDefault(), projectId: this.projectId } : { projectId: this.projectId });
    this.logger.log(`Verifying ID tokens for Firebase project ${this.projectId}`);
    if (!this.checkRevoked) {
      this.logger.warn('No GOOGLE_APPLICATION_CREDENTIALS: revoked Firebase tokens are not detected (development only)');
    }
  }

  verifyIdToken(token: string): Promise<DecodedIdToken> {
    return getAuth(this.app).verifyIdToken(token, this.checkRevoked);
  }

  /** BR-38: removes the sign-in account. An account that is already gone counts as done. */
  async deleteUser(uid: string): Promise<void> {
    try {
      await getAuth(this.app).deleteUser(uid);
    } catch (e) {
      if ((e as { code?: string }).code !== 'auth/user-not-found') throw e;
    }
  }
}
