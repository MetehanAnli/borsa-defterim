// X intent linkine (x.com/intent/post?text=...) gönderilebilecek en uzun kodlanmış metin.
// Eskiden ~9700'e kadar çalışıyordu; Aralık 2026'da X bu uzunlukta "This page is down" veriyor.
// Bu sınırı aşan metinler boş composer ile açılır, metin zaten panoya kopyalanmış olur.
export const X_INTENT_MAX_ENCODED = 4000;
