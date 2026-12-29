// Toolbar click opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
  .catch(error => console.error('setPanelBehavior failed', error));
