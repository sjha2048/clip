function enableOpenOnActionClick(): void {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
}

export default defineBackground(() => {
  enableOpenOnActionClick();
  chrome.runtime.onInstalled.addListener(() => {
    enableOpenOnActionClick();
  });
});
