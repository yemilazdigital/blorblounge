const measurementId = 'G-8KWN909CCF';
window.dataLayer = window.dataLayer || [];
function gtag() {
  window.dataLayer.push(arguments);
}

gtag('js', new Date());
gtag('config', measurementId, {
  allow_google_signals: false,
  allow_ad_personalization_signals: false,
  page_location: location.origin + location.pathname
});

const tag = document.createElement('script');
tag.async = true;
tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + measurementId;
document.head.append(tag);
