// アイコンクリックでアプリ本体 (index.html) を専用ウィンドウで開く。
// 既に開いている場合はそのウィンドウにフォーカスする（録音中の多重起動を防ぐ）。
chrome.action.onClicked.addListener(async () => {
  const appUrl = chrome.runtime.getURL("index.html");

  const tabs = await chrome.tabs.query({ url: appUrl });
  if (tabs.length > 0) {
    const tab = tabs[0];
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    return;
  }

  await chrome.windows.create({
    url: appUrl,
    type: "popup",
    width: 1280,
    height: 860
  });
});
