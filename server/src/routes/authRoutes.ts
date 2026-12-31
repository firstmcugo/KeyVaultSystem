import { Router } from 'express';
import { z } from 'zod';
import {
  attachOptionalUser,
  clearAuthCookie,
  setAuthCookie,
  signSessionToken,
  type AuthenticatedRequest,
} from '../security/auth.js';
import { createRateLimiter, getClientIp } from '../cache/rateLimiter.js';
import { AuthError, authenticateAccount, registerBuyer } from '../services/authService.js';

export const authRoutes = Router();

const authLimiter = createRateLimiter({
  bucket: 'auth:login',
  windowMs: 60_000,
  maxRequests: 20,
  message: '登录或注册请求过于频繁，请 1 分钟后再试',
});

const registerSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, '用户名至少 3 个字符')
    .max(32, '用户名最多 32 个字符')
    .regex(/^[a-zA-Z0-9_]+$/, '用户名仅支持字母、数字和下划线'),
  email: z.string().trim().email('请输入有效邮箱地址').max(160),
  password: z.string().min(8, '密码长度至少为 8 位').max(128),
});

const loginSchema = z.object({
  username: z.string().trim().min(1, '请输入账号').max(160),
  password: z.string().min(1, '请输入密码').max(128),
});

authRoutes.get('/me', attachOptionalUser, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user ?? null });
});

authRoutes.post('/register', authLimiter, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '注册参数无效',
      });
      return;
    }

    const user = await registerBuyer({
      ...parsed.data,
      ipAddress: getClientIp(req),
    });

    const token = signSessionToken(user);
    setAuthCookie(res, token);
    res.status(201).json({ user });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

authRoutes.post('/login', authLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '请输入账号与密码',
      });
      return;
    }

    const user = await authenticateAccount({
      username: parsed.data.username,
      password: parsed.data.password,
      ipAddress: getClientIp(req),
    });

    const token = signSessionToken(user);
    setAuthCookie(res, token);
    res.json({ user });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

authRoutes.post('/admin/login', authLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? '请输入管理员账号和密码',
      });
      return;
    }

    const user = await authenticateAccount({
      username: parsed.data.username,
      password: parsed.data.password,
      expectedRole: 'admin',
      ipAddress: getClientIp(req),
    });

    const token = signSessionToken(user);
    setAuthCookie(res, token);
    res.json({ user });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    next(err);
  }
});

authRoutes.post('/logout', (_req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});
