# RosaTranslate

Chrome (Manifest V3) extension: hover over a word to see its translation in a tooltip.
Select a phrase and hover over the selection to translate the whole phrase.

## Install (unpacked)
1. Open `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Click the toolbar icon to change the target language (default: Turkish), hover delay, or turn it off.

Translation uses the public `translate.googleapis.com` endpoint (no API key); text you hover is sent there.
