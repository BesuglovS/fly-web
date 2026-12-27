# Blender-исходники пилотных ассетов

Здесь лежат воспроизводимые генераторы моделей, которые экспортируются в
`public/assets/models/*.glb`. В прод и `fly-relay.zip` каталог `blender/`
не попадает.

## Состав

- `src/kit.py` — общие примитивы Blender (box/cone/ico/torus, PBR-материалы,
  объединение меша и экспорт GLB);
- `src/nature_props.py` — деревья, камни, бревно, пень, ящик, бочка, лавка,
  барьер, фонарь, остановка;
- `src/city.py` — шесть городских зданий (`city_building_a`…`f`);
- `src/village.py` — избы, церковь, колодец, телега, копна, секция забора;
- `src/stadium.py` — стартовая ферма, мачта прожекторов, корпус табло;
- `src/expansion_a.py` — карьерная техника, контейнеры/кран/корабль/склад,
  печь и роборука завода;
- `src/expansion_b.py` — шале и снежная ель, вагон метро, авиалайнер и вышка
  небесного порта;
- `src/expansion_c.py` — Цитадель и КПП Сити-17, церковь и пилорама Равенхольма;
- `src/expansion_d.py` — рама гоночных ворот, стартовые арки (кольцевая и две
  спортивные), компактная ночная/промышленная/аэропортовая застройка;
- `src/expansion_e.py` — дома (фахверк и каменный городской), модуль трибуны
  стадиона 12×12 м, скальные шпили a/b/c;
- `src/expansion_f.py` — башня/станция/кабина канатной дороги, колонна метро,
  ёмкость завода, терминал и ангар небесного порта;
- `src/expansion_g.py` — дроны соперников `drone_rival_mini/base/racing/hexa`;
- `src/expansion_h.py` — баржа канала Сити-17 `city17_barge` и корпус шагохода
  `city17_strider_body` (ноги и глаз анимируются в приложении);
- `src/expansion_i.py` — припаркованные машины Сити-17 (`parked_car/van/boxtruck`);
- `src/expansion_j.py` — навесные обвесы дрона игрока `drone_skin_*`;
- `src/pilot_assets.py` — точка входа и карта имён.

## Пересборка

```powershell
& 'C:\Program Files\Blender Foundation\Blender 5.3\blender.exe' `
  --factory-startup --background --python blender\src\pilot_assets.py
```

Отдельные ассеты:

```powershell
& 'C:\Program Files\Blender Foundation\Blender 5.3\blender.exe' `
  --factory-startup --background --python blender\src\pilot_assets.py -- village_church stadium_gantry
```

После экспорта:

```powershell
node tools\check-assets.mjs
node tools\test-browser-assets.mjs
.\tools\build-relay-zip.ps1
```

## Соглашения модели

- Единицы — метры; начало координат в центре подошвы (`z=0` в Blender).
- Blender Z-up; glTF-экспорт переводит в Y-up (`+Y` вверх, `+Z` — «вперёд»).
- Один GLB — один объединённый меш с несколькими PBR-материалами; без
  камер, источников света, анимаций, внешних текстур и Draco-сжатия.
- Здания и избы масштабируются инстансами по X/Z под пятно застройки, по Y —
  в ограниченном диапазоне; коллайдеры в `app.js` берут фактические размеры.
- Габариты стадионных объектов совпадают с прежними коллайдерами:
  ферма 10.4 × 6.4 м, мачта 17 м, корпус табло 18.2 × 10.7 м.

## Материалы и лицензии

Все материалы процедурные (Principled BSDF), без растровых текстур. Модели
созданы для проекта; подробности — в `public/assets/LICENSES.md`.
