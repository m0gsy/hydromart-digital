import { AuthenticatedUser } from '../interfaces/authenticated-user';

// Augment Express's Request so guards can attach the authenticated identity.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      /** The service that made this call (platform's service-identity.ts), when one did. */
      internalCaller?: string;
    }
  }
}

export {};
