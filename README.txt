AOA Real Estate landing page
============================

Upload everything in this folder (index.html and the assets folder) to the
root of your web host. Nothing needs building.

Settings live at the bottom of index.html, in the CONFIG block:

  PIXEL_ID     Your Meta pixel ID. Leave empty and no pixel loads.
  BOOKING_URL  Calendly, Cal.com or Google appointment page link. When set,
               the calendar replaces the WhatsApp booking card.
  VIDEO_URL    YouTube embed link (https://www.youtube.com/embed/VIDEO_ID)
               or an .mp4 file. Leave empty and a placeholder box shows.
               Keep .mp4 files under 25 MB (Cloudflare's per-file limit).
  VIDEO_POSTER Still image shown before an .mp4 plays.
  VIDEO_AUTOPLAY true = the .mp4 starts playing silently when someone arrives,
               with a "Tap to watch with sound" button that restarts it with sound.
               (Browsers never allow a video to start by itself with sound.)
               When you replace the video, also update its size and ETag in worker.js.
  WHATSAPP     Number that WhatsApp buttons open (country code, no +).
  WA_MESSAGE   Text pre-filled in the WhatsApp chat.

Pixel events sent once PIXEL_ID is set:
  PageView       on load
  Contact        when a WhatsApp button is tapped
  Schedule       when a Calendly or Cal.com booking completes
  BookCTAClick   (custom) when a "Book" button is tapped
  ReviewOpen     (custom) when a review is opened full size
  VideoPlay      (custom) when an .mp4 video starts

The browser sends Schedule and Lead with an event ID that the server copy below reuses, so Meta
counts each booking once.

Booking tracking from the server (works even when a browser blocks the pixel)
  Cal.com calls https://aoarealestate.com/api/cal-booking for every new booking. worker.js checks
  the call is genuine and sends Lead and Schedule to Meta through the Conversions API, with the
  visitor's Meta click ID (passed into the booking by the page) and hashed phone, email and name.
  Setup:
    1. Events Manager > AOA Real Estate dataset > Settings > Conversions API > Generate access token.
    2. Cloudflare > Workers & Pages > aoa-landing-page > Settings > Variables and Secrets, add two
       secrets: META_CAPI_TOKEN (the token) and CAL_WEBHOOK_SECRET (any long random string).
    3. Cal.com > the consultation event type > Webhooks > New: subscriber URL
       https://aoarealestate.com/api/cal-booking, trigger "Booking created", secret = the same
       string as CAL_WEBHOOK_SECRET.
  Check: https://aoarealestate.com/api/cal-booking shows "ready": true once both secrets are set;
  add ?check=meta to also see whether Meta accepts the token (no event is sent).
  Cal.com's "Ping test" also fails if Meta refuses the token. Logs: Cloudflare > Observability.

Your photo is assets/aaron.jpg. Replace that file to change it.
