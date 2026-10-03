function renderTokenHelp() {
  return `<details class="token-help">
  <summary>How do I get a Facebook token?</summary>
  <div class="token-help-body">
    <ol>
      <li>Open the <a href="https://developers.facebook.com/tools/explorer/" target="_blank" rel="noopener noreferrer">Graph API Explorer</a> and select your app.</li>
      <li>Click <b>Generate Access Token</b> and tick <code>pages_manage_posts</code> — without it the app cannot post.</li>
      <li>Copy the token (starts with <code>EAAG</code>) and paste it into the box above, then click <b>Connect</b>.</li>
    </ol>
    <p>A <b>user token</b> is enough: the app exchanges it for the page tokens it actually posts with, and lists every page the token can reach.</p>
    <p class="token-help-warn">Your Facebook app must be in <b>Live mode</b> (with a public Privacy Policy URL). Tokens from an app still in Development mode post nothing and fail with a confusing permission or decryption error.</p>
  </div>
</details>`;
}

// Dual-mode: loaded as a plain <script> in the browser, required by Node tests.
if (typeof module !== 'undefined') module.exports = { renderTokenHelp };
