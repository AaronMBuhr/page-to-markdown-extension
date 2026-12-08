document.getElementById('convert-btn').addEventListener('click', () => {
    const status = document.getElementById('status');
    status.textContent = 'Converting…';
  
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      const tab = tabs[0];
      if (!tab) {
        status.textContent = 'No active tab.';
        return;
      }
  
      chrome.tabs.sendMessage(
        tab.id,
        { type: 'convert-page-to-markdown' },
        response => {
          if (chrome.runtime.lastError) {
            status.textContent = 'Error: ' + chrome.runtime.lastError.message;
          } else if (response && response.ok) {
            const missing = response.unresolvedImages || 0;
            status.textContent = missing
              ? 'Markdown downloaded. ' + missing + ' image(s) could not be resolved; see the file.'
              : 'Markdown download triggered.';
          } else {
            status.textContent = 'Conversion failed.';
          }
        }
      );
    });
  });
  