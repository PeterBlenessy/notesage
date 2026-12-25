<!--
Svensk "What to Test" för nästa TestFlight-bygge. Skickas automatiskt av
`scripts/ios-testflight.sh`. HTML-kommentarer strippas; bara texten skickas.

TestFlight visar ren text: ingen fetstil, ingen Markdown. Radbrytningar och
tecken överlever, så strukturen byggs av dem — och testare läser detta i en
notis, stående, så det är EN SKÄRM, strukturerad, inte en textvägg:

  En rad om vad det här bygget handlar om.

  NYTT
  • En funktion per punkt, med användarens ord, vad den gör för dem.

  FIXAT
  • En rättning per punkt.

  TESTA
  • Vad som ska petas på, som en instruktion: "Öppna…, sedan…".

Rubriker är versaler på egen rad; punkter börjar med "•". Hoppa över en
sektion som är tom. Ungefär 600 tecken ryms på en skärm; skriptet varnar
över det.

Skriv om den för varje släpp. Gammal text är sämre än ingen alls: den skickar
folk att testa sådant som redan är ute.
-->
Två rättningar: en anteckning du redigerar, och en inspelning du pausat, förblir som du lämnade dem.

RÄTTAT
• Lämnar du en anteckning med Tillbaka eller ett svep sparas det du skrev.
Förut försvann det, och en ny anteckning skapades aldrig.
• En inspelning du pausat förblir pausad efter ett samtal, Siri eller ett
alarm. Förut började den spela in igen av sig själv.

PROVA
• Tryck på + i en mapp, skriv några ord och tryck Tillbaka i stället för
bocken. Anteckningen ska finnas i listan.
• Öppna en anteckning, tryck Redigera, ändra den och svep tillbaka från
vänsterkanten. Öppna den igen: ändringen ska finnas kvar.
• Starta en inspelning, pausa den och ring sedan telefonen eller ställ en
timer. När det är över ska inspelningen fortfarande vara pausad.
