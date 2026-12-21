// Apply the theme before first paint to avoid a flash of the wrong one.
//
// A file rather than an inline <script>: /admin responses carry
// `script-src 'self'`, which blocks inline scripts. Loaded as a classic,
// render-blocking script in <head>, so it still runs before first paint.
//
// This MIRRORS src/lib/theme.ts (`parsePreference` + `resolveTheme`, key
// "ll-theme") and cannot import it — this runs before the bundle exists,
// which is the whole point of it. `dashboard-theme-preference.test.ts`
// pins the two together.
//
// The stored value is a PREFERENCE (system | dark | light), not a theme.
// "lastlight"/"neaform" are the pre-#331 values and mean dark/light — an
// explicit choice someone made, so they are honoured rather than reset.
(function () {
  try {
    var raw = localStorage.getItem("ll-theme");
    var pref =
      raw === "dark" || raw === "lastlight"
        ? "dark"
        : raw === "light" || raw === "neaform"
          ? "light"
          : "system";
    var sysDark =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    var theme =
      pref === "dark"
        ? "lastlight"
        : pref === "light"
          ? "neaform"
          : sysDark
            ? "lastlight"
            : "neaform";
    document.documentElement.setAttribute("data-theme", theme);
  } catch (e) {
    document.documentElement.setAttribute("data-theme", "lastlight");
  }
})();
