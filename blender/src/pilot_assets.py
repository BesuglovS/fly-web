"""Генератор пилотного набора ассетов fly-web (Blender 5.x, headless).

Запуск:
  blender --background --python blender/src/pilot_assets.py -- [asset ...]
Без аргументов собирает весь пилот и пишет GLB в public/assets/models/.
Исходники моделей — этот скрипт и модули рядом (kit/nature_props/city/village/stadium).
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import nature_props as N
import city as C
import village as V
import stadium as S
import expansion_a as EA
import expansion_b as EB
import expansion_c as EC
import expansion_d as ED
import expansion_e as EE
import expansion_f as EF
import expansion_g as EG
import expansion_h as EH
import expansion_i as EI
import expansion_j as EJ

ASSETS = {
    'tree_pine': N.tree_pine,
    'tree_birch': N.tree_birch,
    'rock_boulder': N.rock_boulder,
    'log': N.log_prop,
    'stump': N.stump,
    'crate': N.crate,
    'barrel': N.barrel,
    'bench': N.bench,
    'barrier': N.barrier,
    'street_lamp': N.street_lamp,
    'kiosk': N.kiosk,
    'city_buildings': C.city_buildings,
    'izba': V.village_izbas,
    'village_church': V.village_church,
    'village_well': V.village_well,
    'village_cart': V.village_cart,
    'village_haystack': V.village_haystack,
    'village_fence': V.village_fence,
    'stadium_gantry': S.stadium_gantry,
    'stadium_floodlight': S.stadium_floodlight,
    'stadium_scoreboard': S.stadium_scoreboard,
    'quarry_truck': EA.quarry_truck,
    'quarry_excavator': EA.quarry_excavator,
    'port_containers': EA.port_containers,
    'port_crane': EA.port_crane,
    'port_ship': EA.port_ship,
    'port_warehouse': EA.port_warehouse,
    'foundry_furnace': EA.foundry_furnace,
    'foundry_robot': EA.foundry_robot,
    'alpine_chalet': EB.alpine_chalet,
    'alpine_snow_pine': EB.alpine_snow_pine,
    'metro_train_car': EB.metro_train_car,
    'skyport_airliner': EB.skyport_airliner,
    'skyport_tower': EB.skyport_tower,
    'city17_citadel': EC.city17_citadel,
    'city17_checkpoint': EC.city17_checkpoint,
    'ravenholm_church': EC.ravenholm_church,
    'ravenholm_sawmill': EC.ravenholm_sawmill,
    'race_gate': ED.race_gate,
    'start_arch_loop': ED.start_arch_loop,
    'start_arch_sport_city17': ED.start_arch_sport_city17,
    'start_arch_sport_ravenholm': ED.start_arch_sport_ravenholm,
    'compact_city_gable_a': ED.compact_city_gable_a,
    'compact_city_gable_b': ED.compact_city_gable_b,
    'compact_airport_hub': ED.compact_airport_hub,
    'compact_night_tower': ED.compact_night_tower,
    'compact_industrial_hall': ED.compact_industrial_hall,
    'compact_night_office': ED.compact_night_office,
    'house_fachwerk_a': EE.house_fachwerk_a,
    'house_fachwerk_b': EE.house_fachwerk_b,
    'house_stone': EE.house_stone,
    'stadium_stand_module': EE.stadium_stand_module,
    'rock_spire_a': EE.rock_spire_a,
    'rock_spire_b': EE.rock_spire_b,
    'rock_spire_c': EE.rock_spire_c,
    'alpine_cable_tower': EF.alpine_cable_tower,
    'alpine_cable_station': EF.alpine_cable_station,
    'alpine_cable_cabin': EF.alpine_cable_cabin,
    'metro_column': EF.metro_column,
    'foundry_tank': EF.foundry_tank,
    'skyport_terminal': EF.skyport_terminal,
    'skyport_hangar': EF.skyport_hangar,
    'drone_rival_mini': EG.drone_rival_mini,
    'drone_rival_base': EG.drone_rival_base,
    'drone_rival_racing': EG.drone_rival_racing,
    'drone_rival_hexa': EG.drone_rival_hexa,
    'city17_barge': EH.city17_barge,
    'city17_strider_body': EH.city17_strider_body,
    'parked_car': EI.parked_car,
    'parked_van': EI.parked_van,
    'parked_boxtruck': EI.parked_boxtruck,
    'drone_skin_mini': EJ.drone_skin_mini,
    'drone_skin_base': EJ.drone_skin_base,
    'drone_skin_racing': EJ.drone_skin_racing,
    'drone_skin_hexa': EJ.drone_skin_hexa,
}


def main():
    args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    names = args or list(ASSETS.keys())
    for name in names:
        if name not in ASSETS:
            print('UNKNOWN ASSET', name)
            continue
        ASSETS[name]()
    print('DONE', len(names))


if __name__ == '__main__':
    main()
