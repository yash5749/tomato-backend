import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface AuthUser { sub: string; role: Role }

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

declare module 'fastify' {
  interface FastifyRequest { rawBody?: string }
}

export const authenticate: preHandlerHookHandler = async request => {
  try {
    await request.jwtVerify();
  } catch {
    throw unauthorized('A valid bearer token is required');
  }
};

export function requireRoles(...roles: Role[]): preHandlerHookHandler {
  return async (request: FastifyRequest) => {
    if (!request.user || !roles.includes(request.user.role)) throw forbidden('Role is not permitted for this endpoint');
  };
}

export function assertRole(user: AuthUser | undefined, ...roles: Role[]): asserts user is AuthUser {
  if (!user) throw unauthorized();
  if (!roles.includes(user.role)) throw forbidden();
}
