const { Store } = require("express-session");
const Database = require("better-sqlite3");

// Keep the existing sessions.sqlite schema and millisecond expiry timestamps.
class SessionStore extends Store {
  constructor(filename) {
    super();
    this.db = new Database(filename);
    this.db.exec("CREATE TABLE IF NOT EXISTS sessions (sid PRIMARY KEY, expired, sess)");
    this.read = this.db.prepare("SELECT sess FROM sessions WHERE sid=? AND expired>?");
    this.write = this.db.prepare("INSERT OR REPLACE INTO sessions(sid,expired,sess) VALUES(?,?,?)");
    this.extend = this.db.prepare("UPDATE sessions SET expired=? WHERE sid=? AND expired>?");
    this.remove = this.db.prepare("DELETE FROM sessions WHERE sid=?");
    const cleanup = this.db.prepare("DELETE FROM sessions WHERE expired<=?");
    this.timer = setInterval(() => {
      try { cleanup.run(Date.now()); }
      catch (err) { console.error("Session cleanup failed",err.message); }
    }, 900000).unref();
  }
  expiry(data) {
    const date = data.cookie?.expires;
    return date ? new Date(date).getTime() : Date.now() + (data.cookie?.maxAge ?? 28800000);
  }
  perform(fn, callback) {
    let result;
    try { result = fn(); }
    catch (err) { return process.nextTick(() => callback?.(err)); }
    process.nextTick(() => callback?.(null, result));
  }
  get(id, cb) {
    this.perform(() => {
      const row = this.read.get(id,Date.now());
      return row ? JSON.parse(row.sess) : null;
    },cb);
  }
  set(id, data, cb) {
    this.perform(() => { this.write.run(id,this.expiry(data),JSON.stringify(data)); },cb);
  }
  touch(id, data, cb) {
    this.perform(() => { this.extend.run(this.expiry(data),id,Date.now()); },cb);
  }
  destroy(id, cb) {
    this.perform(() => { this.remove.run(id); },cb);
  }
  close() {
    clearInterval(this.timer);
    this.db.close();
  }
}
module.exports = SessionStore;
