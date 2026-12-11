// The artifact runtime: the one script of the frame at /artifact-frame/, inlined into
// its document (spec 13, "The artifact frame"). The host posts `theme` and `render`;
// the frame answers with `ready`, `height`, `error`, `send` and `open`
// (@hercule/client-core/artifacts). There is no library: the page an agent wrote is
// HTML, CSS, SVG and JS, styled with the theme's variables and the base sheet.
(() => {
  const post = (message) => parent.postMessage(message, "*");
  let drawn = false;
  let takesInput = false;

  window.hercule = {
    data: null,
    // Sends text to the thread as the user's input. Only for an artifact put with
    // --input, and only during user activation: from a click or a key press, never
    // on load, on a timer or on hover. The host checks both again.
    send(text) {
      if (!takesInput) throw new Error("hercule.send: this artifact was put without --input");
      if (!navigator.userActivation.isActive) {
        throw new Error("hercule.send works only from a click or key press");
      }
      post({ type: "send", text: String(text) });
    },
  };

  // The body, not the root: the root's height never drops below the frame's own.
  let lastHeight = 0;
  const measure = () => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height !== lastHeight) post({ type: "height", height: (lastHeight = height) });
  };

  // Draws once per document: the page's scripts would fail on their own `const`s the
  // second time, so a theme change only sets variables. A script set through
  // `innerHTML` does not run, so each one is made again.
  const render = (message) => {
    drawn = true;
    takesInput = message.input === true;
    window.hercule.data = message.data ?? null;
    document.body.innerHTML = message.html;
    for (const old of document.body.querySelectorAll("script")) {
      const script = document.createElement("script");
      for (const { name, value } of old.attributes) script.setAttribute(name, value);
      script.textContent = old.textContent;
      old.replaceWith(script);
    }
    // Measured now as well, because a frame the browser is not painting runs no observer.
    measure();
    new ResizeObserver(measure).observe(document.body);
    void document.fonts.ready.then(measure);
  };

  addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (message?.type === "theme") {
      for (const [name, value] of Object.entries(message.vars)) {
        document.documentElement.style.setProperty(name, value);
      }
    }
    if (message?.type === "render" && !drawn) render(message);
  });

  addEventListener("error", (event) => {
    post({ type: "error", message: `${event.message} (line ${event.lineno})` });
  });
  addEventListener("unhandledrejection", (event) => {
    post({ type: "error", message: String(event.reason?.message ?? event.reason) });
  });
  // A link never navigates the frame: the host opens it outside the app, and only
  // during user activation, as it would refuse to otherwise. The attribute, resolved
  // here, because an SVG link's `href` is an object that cannot be posted.
  addEventListener("click", (event) => {
    const link = event.target.closest?.("a[*|href]");
    const href = link?.getAttribute("href") ?? link?.getAttribute("xlink:href");
    if (!href || href.startsWith("#")) return;
    event.preventDefault();
    if (navigator.userActivation.isActive) {
      post({ type: "open", url: new URL(href, document.baseURI).href });
    }
  });

  post({ type: "ready" });
})();
