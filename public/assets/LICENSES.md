# Пилотные 3D-ассеты уровней

Каталог `public/assets/` содержит локальные GLB-модели пилота для трасс
«Серпантин», «Цунами», «Спираль», «Высокое напряжение» (стадион),
«Лесная дорога», «Городская трасса» и «Деревенская дорога».
Подключение — `public/asset-library.js` + `public/vendor/GLTFLoader.js`
(three.js r160, импорты перенаправлены на локальный `three.module.min.js`).

## Лицензии и происхождение

Все модели в `public/assets/models/*.glb` созданы процедурно в Blender 5.3.1
скриптами из `blender/src/` специально для этого проекта. Сторонние модели,
текстуры, HDRI и звуки в GLB не включались; внешние URI и встроенные
изображения отсутствуют. Материалы — процедурные PBR-цвета Principled BSDF.

Библиотеки MCP (Poly Haven, Poly Pizza, Sketchfab) использовались только для
поиска и оценки подходящих объектов; ни один сторонний файл не копировался.
Поэтому атрибуция третьим лицам для пилотного набора не требуется.

## Состав

| Пак | Модели |
|---|---|
| `shared` | `bench`, `barrier`, `crate`, `barrel` |
| `stadium` | `stadium_gantry`, `stadium_floodlight`, `stadium_scoreboard`, `stadium_stand_module` |
| `forest` | `tree_pine`, `tree_birch`, `rock_boulder`, `log`, `stump` |
| `city` | `city_building_a`…`city_building_f`, `street_lamp`, `kiosk`, `tree_birch` |
| `village` | `izba_a`, `izba_b`, `village_church`, `village_well`, `village_cart`, `village_haystack`, `village_fence`, `tree_pine`, `tree_birch` |
| `quarry` | `quarry_truck`, `quarry_excavator`, `rock_spire_a/b/c` |
| `port` | `port_container_a/b/c`, `port_crane`, `port_ship`, `port_warehouse` |
| `alpine` | `alpine_chalet`, `alpine_snow_pine`, `alpine_cable_tower`, `alpine_cable_station`, `alpine_cable_cabin` |
| `metro` | `metro_train_car`, `metro_column` |
| `skyport` | `skyport_airliner`, `skyport_tower`, `skyport_terminal`, `skyport_hangar` |
| `foundry` | `foundry_furnace`, `foundry_robot`, `foundry_tank` |
| `city17` | `city17_citadel`, `city17_checkpoint`, `city17_barge`, `city17_strider_body`, `parked_car/van/boxtruck` |
| `ravenholm` | `ravenholm_church`, `ravenholm_sawmill` |
| `free` / `free_city` | деревья, валуны, скальные шпили, ящики, бочки, лавки; городские здания и фонари для свободного полёта |
| `gates` | `race_gate` — единая рама ворот (масштаб по радиусу ворот) |
| `arches` | `start_arch_loop`, `start_arch_sport_city17`, `start_arch_sport_ravenholm` |
| `compact` | `compact_airport_hub`, `compact_night_tower`, `compact_night_office`, `compact_industrial_hall`, `compact_city_gable_a/b` |
| `houses` | `house_fachwerk_a/b` (Равенхольм), `house_stone` (Сити-17 и Равенхольм) |
| `drone_skins` | `drone_skin_mini/base/racing/hexa` — навесные обвесы дрона игрока (перекрашиваются под выбранную модель) |
| `traffic` | `parked_car/van/boxtruck` — движущийся трафик `car`/`van`/`boxTruck` (анимация колёс остаётся у процедурного фолбэка и остальных типов) |
| `rivals` | `drone_rival_mini/base/racing/hexa` — упрощённые дроны соперников и сетевых бортов |

## Правила сопровождения

- Исходники и генератор: `blender/src/` (`pilot_assets.py`, `kit.py`,
  `nature_props.py`, `city.py`, `village.py`, `stadium.py`, `expansion_a.py`
  (карьер/порт/завод), `expansion_b.py` (перевал/метро/аэропорт),
  `expansion_c.py` (Сити-17/Равенхольм), `expansion_d.py` (рама ворот,
  стартовые арки, компактная застройка), `expansion_e.py` (фахверковые и
  каменные дома, модуль трибуны, скальные шпили), `expansion_f.py` (канатная
  дорога, колонна метро, ёмкость завода, терминал и ангар аэропорта),
  `expansion_g.py` (дроны соперников 4 моделей), `expansion_h.py` (баржа
  канала Сити-17, корпус шагохода `city17_strider_body`), `expansion_i.py`
  (припаркованные легковая, фургон и фургон-будка Сити-17), `expansion_j.py`
  (навесные обвесы дрона игрока).
- Пересборка: `blender --factory-startup --background --python blender/src/pilot_assets.py`.
- После изменения GLB пересобрать `public/fly-relay.zip` и прогнать
  `node tools/check-assets.mjs`, `node tools/test-browser-assets.mjs`.
- Ассеты необязательны: без них (`?assets=off`) и во время загрузки уровень
  показывает процедурные фолбэки из `public/app.js`.
- GLB-шаблоны и материалы кэшируются на сессию; `clearLevelRoot()` удаляет
  только экземпляры/инстансы уровня и не освобождает общие ресурсы.
