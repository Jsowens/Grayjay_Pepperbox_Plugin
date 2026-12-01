# Grayjay Pepperbox Plugin

A [Grayjay](https://grayjay.app) source plugin for [Pepperbox TV](https://www.pepperbox.tv).

Pepperbox content is for paying subscribers only. You need your own Pepperbox account with an
active subscription. The plugin makes no request to Pepperbox until you have signed in, and it
is not affiliated with Pepperbox.

## Install

In Grayjay, add a plugin from this URL:

    https://raw.githubusercontent.com/Jsowens/Grayjay_Pepperbox_Plugin/main/PepperboxConfig.json

The files are signed; Grayjay checks the signature when it installs and updates the plugin.

## Signing in

1. Open the plugin's settings in Grayjay and tap **Login**.
2. Grayjay opens the official Pepperbox sign-in page (`https://www.pepperbox.tv/login`). Sign in
   there with your email and password, as you would in a browser.
3. Grayjay closes the window when the sign-in is complete.

The plugin never sees your password. Pepperbox's own reCAPTCHA and sign-in checks run
unchanged. Grayjay captures the `Authorization` header the Pepperbox web app sends to
`*.pepperbox.tv` and attaches it to the plugin's requests; the plugin script cannot read it.

## Playback and DRM

Video is protected with Widevine DRM. Playback goes through Pepperbox's own license server, as
the website's player does. Nothing is decrypted or downloaded outside that flow.

## Known limitations

- Sessions expire and the plugin cannot renew them, because the site keeps its refresh token in
  browser storage that Grayjay does not capture. Sign in again when asked.
- "Sign in with Google" may not work inside Grayjay's login window, because Google blocks
  sign-in from embedded webviews. Use email and password.

## License

AGPL-3.0. See `LICENSE`.
