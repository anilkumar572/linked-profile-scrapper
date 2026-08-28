class RequestQueue {
  constructor({ delayMs = 4000 } = {}) {
    this.queue = [];
    this.running = false;
    this.delayMs = delayMs;
  }

  push(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this._run();
    });
  }

  async _run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const { task, resolve, reject } = this.queue.shift();
      try {
        resolve(await task());
      } catch (e) {
        reject(e);
      }
      await new Promise(r => setTimeout(r, this.delayMs));
    }
    this.running = false;
  }
}

module.exports = { RequestQueue };
