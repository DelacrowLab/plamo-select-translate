(() => {
  if (window.__plamoTranslateLoaded) return;
  window.__plamoTranslateLoaded = true;

  let host = null;
  let box = null;
  let closeBtn = null;
  let textEl = null;
  let copyBtn = null;
  let translation = ""; // コピーする訳文(パネルに添える注記は含めない)
  let copyTimer = 0;
  let port = null;
  let lastText = "";
  const RELOAD_MSG = "拡張機能が更新されました。このページを再読み込みしてから、もう一度お試しください。";
  const PDF_HINT = "PDF では、文章を選んでから右クリック →「クイック翻訳で翻訳」を選んでください。";

  // 一時停止はタブで開いているサイトの単位なので、埋め込みのフレームでは一番外側のサイトで判断する
  function currentSite() {
    const origins = location.ancestorOrigins;
    if (!origins?.length) return location.hostname;
    try { return new URL(origins[origins.length - 1]).hostname; } catch (_) { return location.hostname; }
  }

  function ensureUI() {
    if (host) return;
    host = document.createElement("div");
    host.style.cssText = "all:initial;position:absolute;z-index:2147483647;top:0;left:0;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        .box{position:absolute;width:max-content;min-width:200px;max-width:min(640px,calc(100vw - 32px));
          box-sizing:border-box;padding:10px 14px;
          background:#fff;color:#1f2328;border:1px solid #1a73e8;border-radius:8px;
          box-shadow:0 6px 24px rgba(0,0,0,.2);font:14px/1.6 system-ui,"Yu Gothic",sans-serif;
          white-space:pre-wrap;word-break:break-word;overflow-y:auto;overscroll-behavior:contain;color-scheme:light}
        .err{color:#cf222e}
        .hint{color:#59636e}
        .busy .text::after{content:"▍";animation:b 1s steps(2) infinite}
        @keyframes b{50%{opacity:0}}
        .copy{display:block;margin:8px 0 0 auto;padding:2px 10px;border:1px solid #1a73e8;border-radius:6px;background:none;color:#1a73e8;font:12px/1.5 system-ui;cursor:pointer}
        .copy[hidden]{display:none}
        @media (prefers-color-scheme:dark){.copy{color:#4493f8;border-color:#4493f8}}
        .close{position:fixed;top:20px;right:40px;border:0;background:none;font:18px/1 system-ui;cursor:pointer;color:#59636e}
        @media (prefers-color-scheme:dark){.box{background:#1f2328;color:#e6edf3;border-color:#4493f8;color-scheme:dark}}
      </style>
      <div class="box" hidden><div class="text"></div><button class="copy" hidden>コピー</button></div>
      <button class="close" hidden aria-label="閉じる">×</button>`;
    box = root.querySelector(".box");
    closeBtn = root.querySelector(".close");
    closeBtn.addEventListener("click", hide);
    textEl = root.querySelector(".text");
    copyBtn = root.querySelector(".copy");
    copyBtn.addEventListener("click", async () => {
      // http のページなどでは Clipboard API が使えず、失敗する。document.execCommand はページに訳文を書き換えられるので使わない
      let ok = true;
      try { await navigator.clipboard.writeText(translation); } catch (_) { ok = false; }
      copyBtn.textContent = ok ? "コピーしました" : "コピーできませんでした";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copyBtn.textContent = "コピー"; }, 1500);
    });
    document.documentElement.appendChild(host);
  }

  // 拡張機能を更新・再読み込みすると、それ以前から開いていたタブのこのスクリプトは
  // 拡張機能とのつながりが切れ、chrome.* を呼ぶと「Extension context invalidated」エラーになる。
  // そのため、呼ぶ前につながっているかを確かめる。
  function alive() {
    try { return !!chrome.runtime?.id; } catch (_) { return false; }
  }

  function showMessage(msg) {
    ensureUI();
    box.className = "box err";
    textEl.textContent = msg;
    box.hidden = false;
  }

  // 拡張機能との通信路を閉じる(翻訳の途中なら中断される)
  function closePort() {
    if (port) { try { port.disconnect(); } catch (_) {} port = null; }
  }

  // PDF の上では選択位置が分からず、PDF をクリックしてもページに伝わらないので、右上に閉じるボタン付きで出す
  function placeForPdf() {
    box.style.cssText = "position:fixed;top:12px;right:16px;padding-right:40px;max-height:calc(100vh - 24px)";
    closeBtn.hidden = false;
  }

  // 選択した文章のすぐ下に出す。下が狭いときは上に出し、どちらも狭いとき(画面いっぱいの選択など)は画面の下端に重ねる。
  // 訳文がその高さに入りきらないときは、パネルの中でスクロールする
  function place(rect) {
    const GAP = 8;
    const vh = window.innerHeight;
    const vw = document.documentElement.clientWidth;
    // パネルが右端で折り返されて細くならないよう、最大幅ぶんの余白を確保して配置する
    const panelW = Math.min(640, vw - 32);
    const left = Math.max(window.scrollX + 16, Math.min(rect.left + window.scrollX, window.scrollX + vw - panelW - 16));
    const bottom = Math.max(rect.bottom, 0), top = Math.min(rect.top, vh);
    const below = vh - bottom - GAP * 2, above = top - GAP * 2;
    let y = bottom + GAP, height = below, up = false;
    if (below < 240 && above > below) { y = top - GAP; height = above; up = true; }
    if (height < 120) { y = vh - GAP; height = Math.min(vh - GAP * 2, Math.max(120, vh / 2)); up = true; }
    box.style.left = left + "px";
    box.style.top = y + window.scrollY + "px";
    box.style.maxHeight = height + "px";
    box.style.transform = up ? "translateY(-100%)" : ""; // 訳文が伸びるにつれて、上へ広がる
  }

  function hide() {
    closePort();
    if (box) box.hidden = true;
    if (closeBtn) closeBtn.hidden = true;
    if (copyBtn) copyBtn.hidden = true;
  }

  // 選択中のテキストと、その位置を返す。入力欄(textarea / テキスト系の input)の中の選択にも対応する。
  // パスワード欄など、テキスト系以外の input は対象にしない。
  function getSelected() {
    const el = document.activeElement;
    // パスワード欄などテキスト以外の input にフォーカスがあるときは何もしない
    // (選択すると伏せ字「•••」がページの選択範囲として取れてしまうため)
    if (el && el.tagName === "INPUT" && !/^(text|search|url|email|tel)$/i.test(el.type || "text")) return null;
    const isTextInput = el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT");
    if (isTextInput) {
      try {
        const a = el.selectionStart, b = el.selectionEnd;
        if (a != null && b > a) {
          const text = el.value.slice(a, b).trim();
          if (text) return { text, rect: el.getBoundingClientRect() };
        }
      } catch (_) {}
    }
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : "";
    if (!text || sel.rangeCount === 0) return null;
    return { text, rect: sel.getRangeAt(0).getBoundingClientRect() };
  }

  // explicit: 右クリックメニューや Alt+T で翻訳を頼まれたとき true(文字を選んだだけの自動翻訳では false)
  // pdfText: PDF ビューアーの選択はページから読めないので、右クリックメニューから受け取った文章を使う
  function translate(explicit = false, pdfText = "") {
    const picked = pdfText ? { text: pdfText, rect: null } : getSelected();
    if (!picked) return;
    const { text, rect } = picked;
    lastText = text;

    ensureUI();
    hide();
    box.className = "box busy";
    textEl.textContent = "";
    box.hidden = false;
    // 前の翻訳のコピー状態を持ち越さない
    translation = "";
    clearTimeout(copyTimer);
    copyBtn.textContent = "コピー";

    if (rect) place(rect);
    else placeForPdf();

    if (!alive()) return showMessage(RELOAD_MSG);
    try {
      port = chrome.runtime.connect({ name: "translate" });
    } catch (_) {
      return showMessage(RELOAD_MSG);
    }
    const myPort = port;
    // コピーボタンは設定でオンにしたときだけ出す。設定の読み込みが翻訳の完了より遅れたときは、読み込めた時点で出す
    let showCopy = false;
    chrome.storage.sync.get("showCopyButton").then((v) => {
      showCopy = v.showCopyButton === true;
      if (translation) copyBtn.hidden = !showCopy;
    }).catch(() => {});
    // しばらく使っていなかったときは、サーバーがモデルを読み込み直すため数秒かかる。待っていることを知らせる
    let gotAny = false;
    const notes = []; // 訳文の後ろに添える知らせ(予備のモデルで翻訳した、長くて途中までなど)
    const hintTimer = setTimeout(() => {
      if (myPort === port && !gotAny) { box.className = "box busy hint"; textEl.textContent = "準備中…(しばらく使っていなかったときは数秒かかります)"; }
    }, 1500);
    myPort.onMessage.addListener((m) => {
      if (myPort !== port) return; // 新しい翻訳が始まっていたら、古い結果は無視
      if (!gotAny && (m.delta || m.error || m.done)) {
        gotAny = true;
        clearTimeout(hintTimer);
        if (box.classList.contains("hint")) { box.className = "box busy"; textEl.textContent = ""; }
      }
      if (m.skip) {
        // 日本語の文章を「翻訳しない」設定のとき。右クリックや Alt+T で頼まれた場合だけ理由を表示する
        clearTimeout(hintTimer);
        closePort();
        if (explicit) { box.className = "box hint"; textEl.textContent = m.message; }
        else box.hidden = true;
        return;
      }
      if (m.note) { notes.push(`(${m.note})`); return; }
      if (m.delta) textEl.textContent += m.delta;
      if (m.error) { box.className = "box err"; textEl.textContent = m.error; }
      if (m.done) {
        box.className = "box";
        translation = textEl.textContent;
        copyBtn.hidden = !translation || !showCopy;
        if (notes.length) textEl.textContent += "\n\n" + notes.join("\n");
      }
      // 翻訳が終わったら通信路はもう不要なので閉じる(開いたままだとページ移動時に警告が出る)
      if (m.done || m.error) closePort();
    });
    myPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // Chrome 側で閉じられた理由を確認済みにする(警告を出さない)
      if (myPort === port) {
        port = null;
        if (box && box.classList.contains("busy")) box.className = "box";
      }
    });
    myPort.postMessage({ text: text.slice(0, MAX_CHARS + 1), pdf: !!pdfText, title: document.title, pageLang: document.documentElement.lang || "" });
  }

  document.addEventListener("mouseup", async (e) => {
    // ページのスクリプトが作った偽のマウス操作では翻訳しない(勝手に翻訳を繰り返させないため)
    if (!e.isTrusted) return;
    if (host && e.composedPath().includes(host)) return;
    // 選択確定後に判定
    setTimeout(async () => {
      const picked = getSelected();
      if (!picked) return hide();
      // 同じ文字のまま表示中なら、もう一度翻訳しない(選択範囲の中をクリックしたときなど)
      if (picked.text === lastText && box && !box.hidden) return;
      // 拡張機能の更新前から開いていたタブでは、何もしない(エラーを出さない)
      if (!alive()) return;
      let s;
      try {
        s = await chrome.storage.sync.get(["autoTranslate", "targetLang", "altLang", "skipLangs", "pausedSites"]);
      } catch (_) {
        return;
      }
      if (s.autoTranslate === false) return;
      if (s.pausedSites?.includes(currentSite())) return; // このサイトで一時停止中
      // 翻訳しない文章なら、パネルを出さずに何もしない
      const settings = { targetLang: s.targetLang || "ja", altLang: s.altLang ?? "", skipLangs: s.skipLangs };
      if (!(await decideTarget(picked.text, settings, document.documentElement.lang)).target) return;
      translate();
    }, 10);
  });

  document.addEventListener("mousedown", (e) => {
    if (host && e.composedPath().includes(host)) return;
    hide();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });

  // ページを離れるとき(「戻る」用の一時保存を含む)は、Chrome に閉じられる前に自分で閉じる
  window.addEventListener("pagehide", hide);

  // このページで受け持てたら true を返す(返さないと、右クリックのときは別ウィンドウで翻訳する)
  chrome.runtime.onMessage.addListener((m, _sender, respond) => {
    if (m.type === "get-site") return respond(currentSite());
    if (m.type !== "translate-selection") return;
    const isPdf = document.contentType === "application/pdf";
    // ショートカットはタブ全体に届くので、操作中のフレームだけが受け持つ(ほかのフレームに残った選択を訳さない)
    const active = m.selectionText || (document.hasFocus() && !/^I?FRAME$/.test(document.activeElement?.tagName || ""));
    // 右クリックのときは、今の選択が右クリックされた文章と同じ場合だけ受け持つ。
    // 違う場合(選択が消えた、別の枠に別の選択が残っているなど)は受け持たず、右クリックされた文章を別ウィンドウで翻訳する。
    // 改行や空白の扱いが Chrome と異なることがあるので、空白を除いた先頭 100 文字で比べる
    const key = (s) => s.replace(/\s+/g, "").slice(0, 100);
    const picked = getSelected();
    const sameText = !m.selectionText || (picked && key(picked.text) === key(m.selectionText));
    if (picked && active && sameText) {
      translate(true);
    } else if (isPdf && m.selectionText) {
      translate(true, m.selectionText);
    } else if (isPdf) {
      ensureUI();
      hide();
      box.className = "box hint";
      textEl.textContent = PDF_HINT;
      box.hidden = false;
      placeForPdf();
    } else {
      return;
    }
    respond(true);
  });
})();
