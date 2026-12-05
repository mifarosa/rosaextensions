# OdakNot — Siteye Özel Yapışkan Not & Odak Perdesi

Chrome (Manifest V3) eklentisi. Harici kütüphane veya sunucu yok: saf HTML, CSS ve Vanilla JS.

## Özellikler

**Yapışkan not** (`Alt+N`)
- Sayfanın sağ altında sürüklenebilir, yeniden boyutlandırılabilir bir not penceresi açılır; arayüz **Shadow DOM** içindedir, sitenin CSS'i tasarımı bozmaz.
- Yazdıkça otomatik kaydedilir ve `chrome.storage.sync` ile aynı Google hesabındaki bilgisayarlara senkronize olur.
- Her not kendi anahtarıyla saklanır (`note_<normalize_url>`), böylece Chrome'un öğe başı 8 KB sınırına takılmaz.
- URL normalize edilir: `#hash`, `utm_*`, `fbclid`, `gclid`, `msclkid` temizlenir, sorgu parametreleri sıralanır.
- Not üstündeki tek anahtar **Bu Sayfa ↔ Tüm Domain** arasında geçiş yapar (ör. tüm `github.com` için ortak not).
- 3 renk teması: Koyu Antrasit, Sıcak Sarı, Gül Kurusu. Küçült ve sil (iki adımlı onay) butonları vardır.
- Kayıtlı notu olan sayfaya girince sağ altta küçük, silik bir rozet belirir.
- Başka bir cihazda yapılan değişiklikler açık not penceresine canlı yansır.

**Odak Perdesi** (`Alt+F`)
- Tüm sayfayı `rgba(10, 10, 14, 0.82)` perdeyle kaplar; fare altındaki içerik bloğunu (`p`, `article`, `section`, `pre`, `h1–h3`, `table`, kartlar…) SVG mask ile pürüzsüz geçişle aydınlatır.
- Bir bloğa tıklayınca odak o bloğa **kilitlenir** ve kaydırdıkça takip eder.
- `Esc`: kilidi çözer, tekrar `Esc` perdeyi kapatır. Boş bir yere tıklamak da aynı şekilde çalışır.
- Perde `pointer-events: none` olduğundan sayfa kullanılabilir kalır; sitenin kendi `z-index` yapısına dokunulmaz.

**Popup**
- Üstte "Odak Perdesini Aç/Kapat" ve "Bu Sayfaya Not Ekle".
- "Tüm Notlarım": başlık, URL ve önizleme ile tüm notlar (aranabilir). Tıklayınca site yeni sekmede açılır, çöp kutusu notu siler.
- **JSON Dışa Aktar / İçe Aktar**: farklı PC veya tarayıcılara taşıma. İçe aktarma mevcut notlarla birleştirir; aynı anahtarda **daha yeni** olan kazanır.

## Kurulum (paketlenmemiş)

1. Chrome'da `chrome://extensions` adresini aç.
2. Sağ üstten **Geliştirici modu**'nu aç.
3. **Paketlenmemiş öğe yükle**'ye tıkla ve bu `odaknot` klasörünü seç.
4. Eklenti listede görünür; araç çubuğundaki yapboz simgesinden **OdakNot**'u sabitleyebilirsin.
5. Kurulumdan **önce** açık olan sekmeleri yenile (eklenti ilk kullanımda kendini enjekte etmeyi de dener).
6. Kısayolları `chrome://extensions/shortcuts` adresinden değiştirebilirsin (Alt+F bazı sistemlerde menüyle çakışabilir).

## Notlar

- Eklenti simgesine tıklamak popup'ı açar; oradaki **Bu Sayfaya Not Ekle** butonu (veya `Alt+N`) notu açar.
- `chrome://`, Chrome Web Store ve PDF görüntüleyici gibi sayfalarda Chrome içerik betiğine izin vermez; bu sayfalarda kısayol simgede kısa süre kırmızı "!" gösterir.
- `file://` sayfaları için `chrome://extensions` → OdakNot → "Dosya URL'lerine erişime izin ver" açılmalıdır.
- Chrome sync sınırları: öğe başına 8 KB, toplam 100 KB, en fazla 512 öğe. Sınır aşılırsa not alanında uyarı görünür.
- İzinler: `storage` (not kaydı), `activeTab` + `scripting` (içerik betiği henüz yüklenmemiş sekmeye kısayolla enjekte etmek için). Kısayollar manifest'teki `commands` anahtarıyla tanımlıdır.

## Dosyalar

| Dosya | Görev |
|-------|-------|
| `manifest.json` | Manifest V3, izinler, kısayollar |
| `background.js` | Kısayol komutları, sekmeye mesaj iletme / gerekirse betik enjekte etme |
| `content.js` | Shadow DOM yapışkan not + Odak Perdesi motoru |
| `popup.html` / `popup.css` / `popup.js` | Hızlı işlemler, not listesi, JSON dışa/içe aktarma |
| `icons/` | PNG ikonlar, `icon.svg` kaynağı ve bağımlılıksız üretim betiği `make_icons.py` |

İkonları yeniden üretmek için: `python3 icons/make_icons.py`
