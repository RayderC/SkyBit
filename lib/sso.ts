// "Sign in with Amethyst": settings, and the two halves of the sign-in (off to Amethyst, back with a pass).
import crypto from "crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import { getConfig, getUserByUsername, readData, setConfig, updateData, type User } from "./db";
import { getSession } from "./session";
import { recordSignIn } from "./signIns";
import { accountForPass, amethystOrigin, checkedVia, isGoodSecret, noPassword, originFrom, verifyPass, type SsoAccount, type SsoAccounts, type SsoPass } from "./ssoCore";

export const SSO_APP = "skybit";
const COOKIE = "skybit_sso_state";

export function ssoConfig(): { url: string; secret: string; fromEnv: boolean } | null {
  const envUrl = process.env.AMETHYST_URL, envSecret = process.env.AMETHYST_SSO_SECRET;
  const envOrigin = amethystOrigin(envUrl);
  if (envOrigin && isGoodSecret(envSecret)) return { url: envOrigin, secret: envSecret.trim(), fromEnv: true };
  const url = getConfig("sso_url"), secret = getConfig("sso_secret");
  return url && isGoodSecret(secret) ? { url, secret: secret.trim(), fromEnv: false } : null;
}

export function saveSsoConfig(v: { url: string; secret: string } | null) {
  setConfig("sso_url", v ? v.url : "");
  setConfig("sso_secret", v ? v.secret : "");
}

const originOf = (req: NextApiRequest) => originFrom(n => req.headers[n]);
const cookie = (value: string, origin: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/api/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${origin.startsWith("https:") ? "; Secure" : ""}`;

const asAccount = (u: User): SsoAccount => ({ id: u.id, username: u.username, role: u.role, ext: u.amethyst ?? null, roleAt: u.roleAt ?? 0 });

/** SkyBit's accounts, for the Amethyst sign-in (see accountForPass). */
export const accounts: SsoAccounts = {
  app: "SkyBit",
  roles: ["user", "mod", "admin"],
  byExt: ext => { const u = readData().users.find(x => x.amethyst === ext); return u && asAccount(u); },
  byName: name => { const u = getUserByUsername(name); return u && asAccount(u); },
  create: (name, role, roleAt) => updateData(d => {
    const username = name.trim();
    if (username.length < 2 || username.length > 50) throw new Error(`"${username}" won't work as a SkyBit username (2–50 characters).`);
    if (d.users.some(u => u.username.toLowerCase() === username.toLowerCase())) throw new Error(`There's already a SkyBit account named "${username}".`);
    const u: User = { id: d.nextUserId++, username, password: noPassword(), role: role as User["role"], roleAt, created_at: new Date().toISOString() };
    d.users.push(u);
    return asAccount(u);
  }),
  link: (id, ext) => updateData(d => {
    for (const u of d.users) {
      if (u.id === id) { if (ext) u.amethyst = ext; else delete u.amethyst; }
      else if (ext && u.amethyst === ext) delete u.amethyst;
    }
  }),
  setRole: (id, role, roleAt) => updateData(d => {
    const u = d.users.find(x => x.id === id);
    if (u) { u.role = role as User["role"]; u.roleAt = roleAt; }
  }),
  otherAdmin: id => readData().users.some(u => u.role === "admin" && u.id !== id),
};

export function startSso(req: NextApiRequest, res: NextApiResponse) {
  const cfg = ssoConfig();
  const origin = originOf(req);
  if (!cfg) return res.redirect(302, "/login?sso_error=Sign+in+with+Amethyst+isn%27t+set+up");
  const state = crypto.randomBytes(24).toString("base64url");
  // A Hub link says where Amethyst is now, signed with the shared secret: follow it if it moved.
  const via = checkedVia(cfg.secret, req.query.via, req.query.vsig);
  if (via && via !== cfg.url && !cfg.fromEnv) saveSsoConfig({ url: via, secret: cfg.secret });
  const to = new URL("/sso", via ?? cfg.url);
  to.search = new URLSearchParams({ app: SSO_APP, return: `${origin}/api/sso/callback`, state }).toString();
  res.setHeader("Set-Cookie", cookie(state, origin, 600));
  res.redirect(302, to.toString());
}

export async function finishSso(req: NextApiRequest, res: NextApiResponse) {
  const origin = originOf(req);
  const fail = (msg: string) => {
    res.setHeader("Set-Cookie", cookie("", origin, 0));
    res.redirect(302, `/login?sso_error=${encodeURIComponent(msg)}`);
  };
  const cfg = ssoConfig();
  if (!cfg) return fail("Sign in with Amethyst isn't set up here.");
  const saved = req.cookies[COOKIE] ?? "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  if (!saved || saved !== state) return fail("That sign-in didn't start here. Try again.");
  let pass: SsoPass;
  try { pass = verifyPass(cfg.secret, req.query.token, { aud: origin, nonce: saved, app: SSO_APP }); }
  catch (e) { return fail((e as Error).message); }
  if (pass.iss && pass.iss !== cfg.url && !cfg.fromEnv) saveSsoConfig({ url: pass.iss, secret: cfg.secret });
  let user: User | undefined;
  try { user = getUserByUsername(accountForPass(pass, accounts).username); }
  catch (e) { return fail((e as Error).message); }
  if (!user) return fail("That account went away. Try again.");
  const session = await getSession(req, res);
  session.userId = user.id;
  session.username = user.username;
  session.role = user.role;
  session.tokenVersion = user.tokenVersion ?? 0;
  await session.save();
  recordSignIn(user.id, req);
  // iron-session set its cookie already; add ours (cleared) alongside it.
  const prev = res.getHeader("Set-Cookie");
  res.setHeader("Set-Cookie", [...(Array.isArray(prev) ? prev : prev ? [String(prev)] : []), cookie("", origin, 0)]);
  res.redirect(302, "/");
}
