// How Amethyst's Users page reaches SkyBit's accounts (see accountsCore.ts).
import type { ManagedAccounts } from "./accountsCore";
import { bumpTokenVersion, deleteUser, readData, updateData, updateUser, writeBack } from "./db";
import { accounts } from "./sso";

export const managed: ManagedAccounts = {
  ...accounts,
  list: () => readData().users.map(u => ({ id: u.id, username: u.username, role: u.role, ext: u.amethyst ?? null, roleAt: u.roleAt ?? 0, hasPassword: !u.password.startsWith("!sso-") })),
  rename(id, username) {
    const name = username.trim();
    if (!/^[\w.-]{2,50}$/.test(name)) throw new Error("Usernames are 2–50 letters, numbers, _ . or -");
    updateUser(id, { username: name });
  },
  setPasswordHash: (id, hash) => updateUser(id, { password: hash }),
  passwordHash: id => readData().users.find(u => u.id === id)?.password ?? "",
  signOut: id => { bumpTokenVersion(id); },
  remove: id => { deleteUser(id); updateData(d => { d.signIns = d.signIns?.filter(s => s.userId !== id); }); },
  // It's all one file, and nothing else runs in between: on a failure, put back what was there.
  all(fn) {
    const before = readData();
    try { return fn(); } catch (e) { writeBack(before); throw e; }
  },
};
