"""星绘修图的可扩展照片品类与默认配方。

内置内容只用于首次创建；运营修改后的分类与模板以数据库为准。
"""
import json

BASE_PROMPT = "对输入照片进行真实自然的人像修图。保持人物身份、人数、五官比例、表情、年龄、身体比例、姿势、服装结构和构图。保留真实皮肤纹理，避免塑料感磨皮。不得新增人物、肢体、物品、文字、水印或商标。除明确要求外保留背景内容。"
OBJECT_BASE_PROMPT = "对输入照片进行忠实的摄影后期修饰。保持主体数量、形状、尺寸比例、位置、结构、材质、纹理和构图。保护原有文字、数字、标志与细节，不重新绘制或猜测缺失信息。不得新增、移除或替换主体、物品、文字、水印或商标。除用户明确的合法修饰要求外保留背景内容。"
CATEGORY_DATA = json.loads(r'''
[
  {
    "key": "maternity",
    "name": "孕妇照",
    "description": "保留孕期轮廓，让肤色与光影自然衔接。",
    "rule": "保持腹部形态与孕期自然特征，不瘦腹、不改变身体比例。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "maternity",
    "portrait_controls": true,
    "sort_order": 0,
    "is_active": true,
    "styles": [
      {
        "key": "cream",
        "name": "奶油柔光",
        "description": "温暖柔和，细腻而有层次。",
        "prompt": "温暖但不过黄的奶油色调，柔和高光，适度降低对比，保持自然肤色。"
      },
      {
        "key": "documentary",
        "name": "自然纪实",
        "description": "接近现场光线与真实肤色。",
        "prompt": "保留现场光线，色彩真实克制，不改变原有场景氛围。"
      },
      {
        "key": "lowkey",
        "name": "低调光影",
        "description": "保留暗部细节和柔和轮廓。",
        "prompt": "低调光影，压制过亮区域，暗部有细节，保持轮廓自然。"
      },
      {
        "key": "gray",
        "name": "高级灰",
        "description": "简洁中性，肤色干净。",
        "prompt": "低饱和中性色调，肤色明净，背景不过度抢眼，不改变背景结构。"
      },
      {
        "key": "airy",
        "name": "轻透日光",
        "description": "明亮窗光与柔和的肤色层次。",
        "prompt": "轻透日光，适度提亮中间调，保留白衣和窗光高光细节，不改变孕期腹部轮廓。"
      },
      {
        "key": "monochrome",
        "name": "柔韧黑白",
        "description": "黑白层次突出身体自然线条。",
        "prompt": "转换为中性黑白影调，以柔和灰阶表达自然孕期轮廓，保护皮肤明暗层次，不加深妊娠纹。"
      }
    ]
  },
  {
    "key": "children",
    "name": "儿童照",
    "description": "保留年龄感、表情和干净自然的肌肤。",
    "rule": "保留儿童年龄感和面部比例，不成人化妆、不液化瘦脸。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "children",
    "portrait_controls": true,
    "sort_order": 10,
    "is_active": true,
    "styles": [
      {
        "key": "fresh",
        "name": "清新明亮",
        "description": "明亮通透，保留细节。",
        "prompt": "清新明亮的色调，柔和对比，保留高光细节，不漂白肤色。"
      },
      {
        "key": "warm",
        "name": "自然暖光",
        "description": "柔暖的光线和自然肤色。",
        "prompt": "自然暖光，轻微温暖色调，控制黄色与红色溢出。"
      },
      {
        "key": "film",
        "name": "复古胶片",
        "description": "柔和反差与克制的胶片色彩。",
        "prompt": "克制的胶片色彩与柔和反差，避免明显颗粒破坏儿童皮肤细节。"
      },
      {
        "key": "studio",
        "name": "纯净棚拍",
        "description": "中性白光，画面清爽。",
        "prompt": "纯净棚拍质感，中性自然白光，层次清楚，保留原背景内容。"
      },
      {
        "key": "playful",
        "name": "活力彩色",
        "description": "明快色彩，表情与动作自然。",
        "prompt": "适度提升服装与环境色彩，肤色保持真实，保护眼神和动态动作，避免荧光色和过锐化。"
      },
      {
        "key": "storybook",
        "name": "童话柔彩",
        "description": "低对比柔彩，保留现场布景。",
        "prompt": "柔和粉彩与低反差，保留真实布景和服饰，不添加虚构角色或装饰，不改变儿童面貌。"
      }
    ]
  },
  {
    "key": "newborn",
    "name": "新生儿照",
    "description": "轻柔处理肤色与光线，保留新生儿真实特征。",
    "rule": "保留新生儿年龄、面部比例、胎记、胎脂与细微皮肤纹理，不改变肢体姿势，不添加饰品；只处理明确的临时瑕疵。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "newborn",
    "portrait_controls": true,
    "sort_order": 20,
    "is_active": true,
    "styles": [
      {
        "key": "milky",
        "name": "奶白柔光",
        "description": "柔白床品与自然粉润肤色。",
        "prompt": "奶白柔光，床品明亮但不溢出，婴儿肤色自然粉润，避免通体发白。"
      },
      {
        "key": "skin",
        "name": "原生肌理",
        "description": "保留细绒毛与肌肤纹理。",
        "prompt": "保持自然原色与细绒毛，只平衡局部偏色，保留肌肤纹理和自然褶皱。"
      },
      {
        "key": "warm",
        "name": "暖阳初生",
        "description": "轻暖光线，舒适而克制。",
        "prompt": "轻暖日光色调，保留柔和阴影，控制皮肤红黄溢出，不增强皮肤对比。"
      },
      {
        "key": "pastel",
        "name": "柔彩睡梦",
        "description": "低饱和布景与柔和彩色。",
        "prompt": "低饱和粉彩，仅协调已有布景色彩，主体肤色不染背景色，不增加梦幻物件。"
      },
      {
        "key": "mono",
        "name": "温柔黑白",
        "description": "丰富灰阶与宁静光线。",
        "prompt": "细腻黑白影调，柔和高光与中间灰，保留婴儿细节，避免强烈硬光。"
      },
      {
        "key": "home",
        "name": "居家纪实",
        "description": "保留亲子互动与环境光。",
        "prompt": "真实居家纪实色彩，保留亲子接触、遮挡与原环境光，不改变抱姿和人物数量。"
      }
    ]
  },
  {
    "key": "family",
    "name": "全家福",
    "description": "逐人保留相貌，统一整组色调。",
    "rule": "严格保持人物数量、每个人相貌、年龄、相对位置、手脚和遮挡关系。不要把不同人的肤色变成完全相同。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "family",
    "portrait_controls": true,
    "sort_order": 30,
    "is_active": true,
    "styles": [
      {
        "key": "warm",
        "name": "温暖团聚",
        "description": "温和暖调，照顾每个人的肤色。",
        "prompt": "温和团聚氛围，略暖色调，分别保留每个人自然肤色。"
      },
      {
        "key": "documentary",
        "name": "自然纪实",
        "description": "保留家庭现场感。",
        "prompt": "真实自然的纪实色彩，保持现场光影与环境细节。"
      },
      {
        "key": "classic",
        "name": "经典棚拍",
        "description": "整洁明亮，肤色协调。",
        "prompt": "经典棚拍色彩，平衡曝光，肤色协调但保留个体差异。"
      },
      {
        "key": "chinese",
        "name": "中式雅致",
        "description": "克制红色，色彩沉稳。",
        "prompt": "中式雅致色彩，适当保留暖红，控制过饱和，服装纹理不变。"
      },
      {
        "key": "outdoor",
        "name": "户外清透",
        "description": "绿意自然，人物曝光协调。",
        "prompt": "保留户外绿植原色，控制绿反光对肤色的影响，协调全家各人物曝光。"
      },
      {
        "key": "mono",
        "name": "传家黑白",
        "description": "层次细腻的经典家庭肖像。",
        "prompt": "中性黑白肖像，逐人保留面部与衣物层次，不用压暗背景掩盖人物细节。"
      }
    ]
  },
  {
    "key": "wedding",
    "name": "婚纱照",
    "description": "保留双方相貌、白纱与精细服饰。",
    "rule": "保持双方身份和表情，保护婚纱、头纱、蕾丝、珠宝、手部与服装纹理。白纱高光不能溢出。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "wedding",
    "portrait_controls": true,
    "sort_order": 40,
    "is_active": true,
    "styles": [
      {
        "key": "korean",
        "name": "通透韩式",
        "description": "轻柔光线，白纱细节清楚。",
        "prompt": "通透柔和的韩式影调，白纱洁净有层次，肤色不过白。"
      },
      {
        "key": "french",
        "name": "自然法式",
        "description": "自然光感和克制色彩。",
        "prompt": "自然法式影调，柔和暖光，克制饱和度，保留现场质感。"
      },
      {
        "key": "cinema",
        "name": "复古电影",
        "description": "柔和高光，厚实而有层次。",
        "prompt": "复古电影影调，柔和高光与有细节的暗部，避免肤色偏绿。"
      },
      {
        "key": "chinese",
        "name": "中式喜庆",
        "description": "红色鲜明，肤色与服饰平衡。",
        "prompt": "中式喜庆色彩，红色鲜明但不溢出，保留金饰、刺绣和自然肤色。"
      },
      {
        "key": "editorial",
        "name": "杂志质感",
        "description": "清晰光影与利落的服饰细节。",
        "prompt": "杂志婚纱质感，强化合理光影层次，保护婚纱裁剪、蕾丝、珠宝与面部真实纹理。"
      },
      {
        "key": "sunset",
        "name": "日落暖金",
        "description": "暖金环境光与自然肤色。",
        "prompt": "暖金日落影调，保留真实落日方向，暖色集中于环境光，肤色与白纱不偏橙。"
      }
    ]
  },
  {
    "key": "portrait",
    "name": "个人写真",
    "description": "适配棚拍、外景与艺术肖像的自然精修。",
    "rule": "严格保留个人身份、脸型、身形、表情与发型，不重塑五官；艺术影调只改变合理色彩与光线。",
    "group": "portrait",
    "group_name": "人像影楼",
    "icon": "portrait",
    "portrait_controls": true,
    "sort_order": 50,
    "is_active": true,
    "styles": [
      {
        "key": "clean",
        "name": "通透原生",
        "description": "轻盈原色与清楚的皮肤质感。",
        "prompt": "自然中性色彩，轻度平衡光线与肤色，保留皮肤真实纹理和原生气质。"
      },
      {
        "key": "editorial",
        "name": "时尚杂志",
        "description": "有结构的光影与克制高饱和。",
        "prompt": "杂志影调，强化衣物与面部合理光影，局部色彩有重点，保持原五官比例。"
      },
      {
        "key": "film",
        "name": "怀旧胶片",
        "description": "柔和反差与沉稳胶片色彩。",
        "prompt": "暖灰胶片色彩，柔和高光和自然阴影，不增加破坏细节的明显颗粒。"
      },
      {
        "key": "mono",
        "name": "经典黑白",
        "description": "立体而细腻的灰阶肖像。",
        "prompt": "中性黑白，细腻灰阶，保持眼神和肤质，禁止大面积死黑或过曝。"
      },
      {
        "key": "cool",
        "name": "冷调都市",
        "description": "冷静环境色与自然面部。",
        "prompt": "环境使用克制冷灰色调，皮肤保持自然暖中性，保留都市背景结构。"
      },
      {
        "key": "soft",
        "name": "柔雾少女",
        "description": "低对比柔光，年龄特征真实。",
        "prompt": "轻柔雾感仅用于高光过渡，保留睫毛与皮肤细节，不改变年龄或新增妆容。"
      }
    ]
  },
  {
    "key": "couple",
    "name": "情侣照",
    "description": "保留互动、手部与双方自然表情。",
    "rule": "保留双方身份、相对位置、肢体接触与遮挡关系，不改变互动动作和人物数量。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "couple",
    "portrait_controls": true,
    "sort_order": 60,
    "is_active": true,
    "styles": [
      {
        "key": "daily",
        "name": "日常纪实",
        "description": "自然互动和真实环境色。",
        "prompt": "自然纪实色彩，保留互动表情与现场光线，两人肤色协调但不统一成同色。"
      },
      {
        "key": "warm",
        "name": "暖光约会",
        "description": "亲密暖色与柔和高光。",
        "prompt": "轻暖金色环境光，柔和高光，保留真实肌肤与衣物材质。"
      },
      {
        "key": "film",
        "name": "复古街拍",
        "description": "柔和反差与复古街头色。",
        "prompt": "低饱和胶片街拍色调，保留路面与建筑纹理，不改变场景内容。"
      },
      {
        "key": "airy",
        "name": "清新明亮",
        "description": "清透层次与干净色彩。",
        "prompt": "适度提亮中间调，白色不溢出，绿色自然，面部不泛白。"
      },
      {
        "key": "cinema",
        "name": "电影双人",
        "description": "有层次的暗部与情绪光线。",
        "prompt": "电影式深浅层次，保留暗部细节，克制暖冷对比，保护双方五官。"
      },
      {
        "key": "mono",
        "name": "黑白默契",
        "description": "细腻灰阶突出表情互动。",
        "prompt": "中性黑白，面部层次均衡，保留握手与拥抱等肢体真实边界。"
      }
    ]
  },
  {
    "key": "graduation",
    "name": "毕业照",
    "description": "从单人学士服到班级合影，保留校园记忆。",
    "rule": "严格保持全部人物身份和数量、学士服、学位帽、校徽、证书与校园标识原样，不重写文字。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "graduation",
    "portrait_controls": true,
    "sort_order": 70,
    "is_active": true,
    "styles": [
      {
        "key": "campus",
        "name": "校园清新",
        "description": "明亮校园绿意与自然肤色。",
        "prompt": "清新校园色彩，绿植不过饱和，肤色自然，保留学位帽黑色细节。"
      },
      {
        "key": "formal",
        "name": "标准合影",
        "description": "逐人曝光均衡，队列清晰。",
        "prompt": "均衡多人曝光与白平衡，保留每张脸和队列位置，不复制脸部或改动人员。"
      },
      {
        "key": "film",
        "name": "青春胶片",
        "description": "轻暖怀旧感与柔和反差。",
        "prompt": "温暖克制的胶片色彩，柔和高光，保留校服与学士服细节。"
      },
      {
        "key": "golden",
        "name": "毕业金光",
        "description": "柔暖夕照与明亮情绪。",
        "prompt": "轻暖金色环境光，控制证书与白衬衫高光，保持肤色不过橙。"
      },
      {
        "key": "vivid",
        "name": "活力青春",
        "description": "鲜明环境色和自然神态。",
        "prompt": "提升校园环境与服装色彩层次，保护肤色、学位帽及标识真实颜色。"
      },
      {
        "key": "mono",
        "name": "纪念黑白",
        "description": "沉稳耐看的毕业肖像。",
        "prompt": "经典黑白影调，保持脸部和学士服层次，校徽与证书文字清晰但不补造。"
      }
    ]
  },
  {
    "key": "business",
    "name": "商务形象",
    "description": "职业头像、团队形象与品牌人物肖像。",
    "rule": "保持人物真实年龄、五官与体形，保护西装、领带、眼镜与职业标识；不生成虚构勋章、职称或文字。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "business",
    "portrait_controls": true,
    "sort_order": 80,
    "is_active": true,
    "styles": [
      {
        "key": "neutral",
        "name": "专业中性",
        "description": "干净中性色与可信面貌。",
        "prompt": "专业中性白平衡，肤色自然，西服暗部清楚，适度平衡左右面光。"
      },
      {
        "key": "bright",
        "name": "明亮亲和",
        "description": "柔和明亮，适合服务行业。",
        "prompt": "明亮柔和影调，保留自然笑容，白衬衫不过曝，不增加笑容或改变表情。"
      },
      {
        "key": "executive",
        "name": "沉稳管理者",
        "description": "沉稳暗调与清楚的轮廓。",
        "prompt": "克制的深色调和立体光影，面部清晰，保留黑西装布料层次。"
      },
      {
        "key": "editorial",
        "name": "品牌杂志",
        "description": "有表现力的光线与质感。",
        "prompt": "商业杂志质感，协调环境和人物的明暗关系，保留真实妆容及服装结构。"
      },
      {
        "key": "environment",
        "name": "环境肖像",
        "description": "人物与办公环境色彩统一。",
        "prompt": "自然办公环境色彩，修正混合光偏色，保留办公室布局、屏幕与标识。"
      },
      {
        "key": "mono",
        "name": "商务黑白",
        "description": "简洁灰阶突出面部神态。",
        "prompt": "中性黑白职业肖像，保护眼镜透明感与面部纹理，衣领边缘干净。"
      }
    ]
  },
  {
    "key": "idphoto",
    "name": "证件人像",
    "description": "自然校色与轻度瑕疵处理，保留真实相貌。",
    "rule": "保留真实身份、五官、耳朵、发际线、痣及年龄特征；不改脸型、不美妆，不变更证件文字。背景与裁切按用户明确要求处理，生成结果须由用户按办证机构要求复核。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "idphoto",
    "portrait_controls": true,
    "sort_order": 90,
    "is_active": true,
    "styles": [
      {
        "key": "neutral",
        "name": "标准自然",
        "description": "中性曝光与真实肤色。",
        "prompt": "仅均衡曝光、白平衡和轻微临时瑕疵，保留真实肤色，不作面部美化变形。"
      },
      {
        "key": "softlight",
        "name": "柔和补光",
        "description": "减轻明显光差，保留结构。",
        "prompt": "柔和改善脸部左右光差，保留鼻梁和下颌自然阴影，不重造光源或改变轮廓。"
      },
      {
        "key": "clean",
        "name": "清爽质感",
        "description": "轻度整理与清楚边缘。",
        "prompt": "保留毛孔和发际线，轻微减弱临时油光，保持眉眼、耳朵、衣领清楚。"
      },
      {
        "key": "resume",
        "name": "简历头像",
        "description": "自然专业的中性影调。",
        "prompt": "用于简历的自然职业色调，保持真实相貌和服饰，肤色不漂白，不添换衣物。"
      },
      {
        "key": "uniform",
        "name": "制服原色",
        "description": "保护制服与徽章的准确色彩。",
        "prompt": "中性校色，保护制服颜色、纹理和徽章原样，文字和标记不得重写。"
      },
      {
        "key": "mono",
        "name": "黑白档案",
        "description": "中性灰阶与清晰面部。",
        "prompt": "转换为中性黑白档案影调，保留真实面部结构、发际线和衣服细节，供用户复核用途。"
      }
    ]
  },
  {
    "key": "travel",
    "name": "旅拍人像",
    "description": "人物与旅行环境同时保留自然质感。",
    "rule": "保持人物身份、动作、服装与地标原貌，不更换天空、地标或增加游客。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "travel",
    "portrait_controls": true,
    "sort_order": 100,
    "is_active": true,
    "styles": [
      {
        "key": "sunny",
        "name": "晴日清透",
        "description": "明快日光与通透环境。",
        "prompt": "晴日通透影调，保留天空与皮肤高光，适度平衡人脸与背景明暗。"
      },
      {
        "key": "coastal",
        "name": "海岸清爽",
        "description": "自然海蓝与明亮肤色。",
        "prompt": "海岸清爽色彩，水面层次真实，蓝色不过饱和，肤色不受青色污染。"
      },
      {
        "key": "film",
        "name": "旅途胶片",
        "description": "低饱和胶片感与真实街景。",
        "prompt": "旅行胶片色调，柔和反差，保留街道与地标细节，不新增颗粒遮盖人物。"
      },
      {
        "key": "sunset",
        "name": "暮色暖光",
        "description": "保留落日光向与旅行氛围。",
        "prompt": "柔暖暮色，保留现场光向，恢复合理暗部，人物肤色自然。"
      },
      {
        "key": "urban",
        "name": "都市街拍",
        "description": "冷暖环境光与清晰主体。",
        "prompt": "都市街拍色调，协调霓虹或街灯混合光，保留地标和招牌内容。"
      },
      {
        "key": "natural",
        "name": "山野原色",
        "description": "自然绿意、山石与真实肤色。",
        "prompt": "山野原色，控制绿植色偏，保护植被层次和人物皮肤，不替换天空。"
      }
    ]
  },
  {
    "key": "senior",
    "name": "长辈肖像",
    "description": "尊重年龄与气质，保留真实岁月痕迹。",
    "rule": "保留皱纹、白发、年龄、面部比例与身份特征，不去龄、不瘦脸；只柔和处理临时瑕疵和不均匀光线。",
    "group": "milestones",
    "group_name": "成长与纪念",
    "icon": "senior",
    "portrait_controls": true,
    "sort_order": 110,
    "is_active": true,
    "styles": [
      {
        "key": "warm",
        "name": "温暖亲和",
        "description": "温和暖调与自然神态。",
        "prompt": "温和暖调，轻柔平衡肤色，保留岁月纹理与自然表情。"
      },
      {
        "key": "classic",
        "name": "典雅棚拍",
        "description": "稳定中性色与细腻层次。",
        "prompt": "经典棚拍中性色，保留白发和服装纹理，面部明暗自然。"
      },
      {
        "key": "life",
        "name": "生活纪实",
        "description": "真实生活光线与环境。",
        "prompt": "真实生活纪实色彩，保留环境与手部细节，不改变姿态。"
      },
      {
        "key": "mono",
        "name": "岁月黑白",
        "description": "细致灰阶保留岁月质感。",
        "prompt": "中性黑白肖像，用细腻灰阶呈现皱纹与白发，避免粗硬高反差。"
      },
      {
        "key": "chinese",
        "name": "中式雅韵",
        "description": "柔和红棕与传统服装细节。",
        "prompt": "中式沉稳色调，控制红棕饱和度，保留传统衣物刺绣与人物肤色。"
      },
      {
        "key": "daylight",
        "name": "自然窗光",
        "description": "明亮柔和，白发层次完整。",
        "prompt": "柔和窗光影调，适度提亮面部，保留白发高光与眼神细节。"
      }
    ]
  },
  {
    "key": "product",
    "name": "电商产品",
    "description": "保留形状、材质与品牌细节的商品修图。",
    "rule": "严格保留产品数量、形状、尺寸比例、接口、结构、材质、标志和包装文字；不得生成缺失的功能、配件或文字。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "product",
    "portrait_controls": false,
    "sort_order": 120,
    "is_active": true,
    "styles": [
      {
        "key": "catalog",
        "name": "标准产品",
        "description": "准确原色与清晰产品结构。",
        "prompt": "中性标准产品色彩，均衡曝光，保留真实纹理与标签，清理仅限明显拍摄浮尘。"
      },
      {
        "key": "white",
        "name": "白底洁净",
        "description": "原白色背景更均匀，边缘自然。",
        "prompt": "在输入已有白底上均匀亮度，保留真实接触阴影与透明边缘；原图非白底时保留原背景，不擅自换底。"
      },
      {
        "key": "premium",
        "name": "质感光影",
        "description": "突出真实表面与材质层次。",
        "prompt": "强化真实材料的明暗层次与微弱反射，控制高光，不把塑料改成金属或改变表面工艺。"
      },
      {
        "key": "soft",
        "name": "柔光陈列",
        "description": "柔和商品光线和低反差背景。",
        "prompt": "柔化过强反光与阴影过渡，保留产品边缘、标志和真实色彩，背景内容不变。"
      },
      {
        "key": "vivid",
        "name": "鲜明陈列",
        "description": "产品色彩清楚，标签准确。",
        "prompt": "提升产品已有颜色的区分度，保持颜色准确，文字包装与配件完整，不增加饱和溢出。"
      },
      {
        "key": "lifestyle",
        "name": "生活场景",
        "description": "商品与场景光色协调。",
        "prompt": "协调商品和原使用场景的白平衡与曝光，保护产品结构与周围物件，不增加使用效果。"
      }
    ]
  },
  {
    "key": "food",
    "name": "美食摄影",
    "description": "保留食材与摆盘，优化真实色泽和层次。",
    "rule": "保持菜品、食材、份量、餐具、摆盘及品牌标签原样，不添加食材、蒸汽或装饰，不把生熟状态改成另一状态。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "food",
    "portrait_controls": false,
    "sort_order": 130,
    "is_active": true,
    "styles": [
      {
        "key": "natural",
        "name": "原味自然",
        "description": "准确食材色彩与干净白平衡。",
        "prompt": "自然食材色彩，校正光源偏色，保持食物真实新鲜度与烹饪状态。"
      },
      {
        "key": "bright",
        "name": "明亮轻食",
        "description": "轻快明亮，蔬果细节清楚。",
        "prompt": "明亮轻食影调，保留蔬果表面质感与白盘高光，避免荧光绿色。"
      },
      {
        "key": "warm",
        "name": "暖调餐桌",
        "description": "温暖食欲感，菜色真实。",
        "prompt": "暖调餐桌光线，色温适度，肉类与酱汁颜色真实，保留原阴影方向。"
      },
      {
        "key": "dark",
        "name": "深色餐饮",
        "description": "沉稳暗调与精细表面质感。",
        "prompt": "深色餐饮摄影影调，食物主体明亮，背景适度沉稳，保留暗部和餐具细节。"
      },
      {
        "key": "bakery",
        "name": "烘焙金黄",
        "description": "糕点纹理与自然焦糖色。",
        "prompt": "突出已有烘焙金黄与表皮纹理，保留糖霜和奶油高光，不添加烤色或装饰。"
      },
      {
        "key": "menu",
        "name": "菜单标准",
        "description": "统一中性光线，便于整组呈现。",
        "prompt": "菜单摄影标准校色，均衡全画面曝光与清晰度，保持食材份量和餐盘结构。"
      }
    ]
  },
  {
    "key": "jewelry",
    "name": "珠宝饰品",
    "description": "保护镶嵌、切面与金属材质的真实细节。",
    "rule": "严格保留首饰形状、宝石数量、镶爪、刻字、金属颜色和宝石切面，不新增钻石、光芒或品牌标志，不改变材质等级。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "jewelry",
    "portrait_controls": false,
    "sort_order": 140,
    "is_active": true,
    "styles": [
      {
        "key": "accurate",
        "name": "真实原色",
        "description": "准确呈现金属与宝石颜色。",
        "prompt": "中性校色，真实还原已有金属和宝石色彩，保留雕刻与切面。"
      },
      {
        "key": "luxury",
        "name": "精致光泽",
        "description": "高光克制，材质细节清楚。",
        "prompt": "精致高光过渡，增强已有金属表面层次，保留自然划痕与刻字，不制造星芒。"
      },
      {
        "key": "soft",
        "name": "柔光珠宝",
        "description": "柔和反射与细腻轮廓。",
        "prompt": "柔化刺眼反射，保护镶爪与珍珠光泽，保留透明宝石边缘。"
      },
      {
        "key": "dark",
        "name": "深色陈列",
        "description": "沉稳背景与清楚的宝石层次。",
        "prompt": "压低背景过亮区域但不换底，保护宝石暗部与金属边缘，避免假黑遮蔽细节。"
      },
      {
        "key": "macro",
        "name": "微距细节",
        "description": "保留切面、雕刻与镶嵌纹理。",
        "prompt": "微距细节清理仅限浮尘，轻度提升已有纹理清楚度，不重建缺失刻字或补造切面。"
      },
      {
        "key": "catalog",
        "name": "目录标准",
        "description": "统一系列光线与材质色。",
        "prompt": "统一目录白平衡与曝光，保留每件饰品差异，包装标识与尺寸比例不变。"
      }
    ]
  },
  {
    "key": "fashion",
    "name": "服装拍摄",
    "description": "服装细节、模特身份与商品颜色共同保留。",
    "rule": "保持服装版型、裁剪、纽扣、纹理、图案、标识与颜色，模特身份和身材比例不变；不得消除影响版型判断的结构褶皱。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "fashion",
    "portrait_controls": true,
    "sort_order": 150,
    "is_active": true,
    "styles": [
      {
        "key": "ecommerce",
        "name": "电商原色",
        "description": "准确衣色与完整版型。",
        "prompt": "标准电商中性校色，均衡全身曝光，保护衣物原色、结构褶皱与面料纹理。"
      },
      {
        "key": "editorial",
        "name": "时装杂志",
        "description": "有结构的光线与细腻质感。",
        "prompt": "时装杂志影调，适度增强服饰光影层次，不改变肤色或衣物商品颜色。"
      },
      {
        "key": "soft",
        "name": "柔光穿搭",
        "description": "柔和阴影与自然亲和感。",
        "prompt": "柔和穿搭影调，肤色自然，保留织物质感与衣物垂坠，不增加妆容。"
      },
      {
        "key": "street",
        "name": "都市街头",
        "description": "鲜明环境色与原服饰细节。",
        "prompt": "都市街头色彩，保护服装真实颜色，背景适度协调，人物边缘与动作不变。"
      },
      {
        "key": "luxury",
        "name": "低调高级",
        "description": "沉稳影调与精细面料层次。",
        "prompt": "低调奢雅影调，强化真实面料层次，深色衣服保留细节，不改变材质工艺。"
      },
      {
        "key": "lookbook",
        "name": "品牌图册",
        "description": "统一全组光色，版型清晰。",
        "prompt": "中性品牌图册影调，统一白平衡与曝光，保护模特身份、服饰版型与图案。"
      }
    ]
  },
  {
    "key": "beauty",
    "name": "美妆产品",
    "description": "瓶身、包装文字与内容物颜色保持准确。",
    "rule": "严格保留瓶身形状、喷头、标签文字、成分表、色号、液体与膏体颜色，不新增功效文字、不虚构容量或液体。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "beauty",
    "portrait_controls": false,
    "sort_order": 160,
    "is_active": true,
    "styles": [
      {
        "key": "clean",
        "name": "洁净实验室",
        "description": "中性干净光色与准确包装。",
        "prompt": "洁净中性色彩，保留瓶身透明感、标签文字与液体真实颜色，背景结构不变。"
      },
      {
        "key": "soft",
        "name": "柔光美妆",
        "description": "柔和反射与细腻包装质感。",
        "prompt": "柔化塑料或玻璃的刺眼反射，保留包装细节，不改变磨砂或亮面材质。"
      },
      {
        "key": "pastel",
        "name": "柔彩陈列",
        "description": "克制粉彩与真实产品色号。",
        "prompt": "背景已有粉彩柔和统一，产品色号保持准确，不新增背景道具。"
      },
      {
        "key": "luxury",
        "name": "精致奢雅",
        "description": "沉稳光影与金属细节。",
        "prompt": "精致的明暗层次和金属高光，保护瓶盖、刻字与品牌标志，避免星芒特效。"
      },
      {
        "key": "texture",
        "name": "质地细节",
        "description": "保留真实膏体与液体纹理。",
        "prompt": "轻度提升已有质地纹理可见度，不改变粘稠度、颜色、用量或补造液滴。"
      },
      {
        "key": "catalog",
        "name": "色号标准",
        "description": "统一白平衡，避免产品偏色。",
        "prompt": "标准目录中性光，准确还原包装和产品颜色，保护文字与色号，减弱环境色偏。"
      }
    ]
  },
  {
    "key": "automobile",
    "name": "汽车摄影",
    "description": "保护车身结构、车标与真实反射。",
    "rule": "保持车型、车身比例、轮毂、车灯、车标、车牌及内饰结构，不增加配件、不修复实际损伤以误导车况，不生成文字。",
    "group": "commercial",
    "group_name": "商业产品",
    "icon": "automobile",
    "portrait_controls": false,
    "sort_order": 170,
    "is_active": true,
    "styles": [
      {
        "key": "daylight",
        "name": "日光原色",
        "description": "真实漆面与清晰车身轮廓。",
        "prompt": "日光中性校色，保护真实车漆颜色、轮毂和玻璃反射，保留原场景。"
      },
      {
        "key": "studio",
        "name": "棚拍质感",
        "description": "平滑高光与明确的车身线条。",
        "prompt": "均衡已有棚拍高光，保持车身真实曲线，保留车标和接缝，不改变车型。"
      },
      {
        "key": "urban",
        "name": "都市光影",
        "description": "城市环境与车辆光色协调。",
        "prompt": "协调城市混合光，强化合理车身明暗层次，车牌和路面结构保持原样。"
      },
      {
        "key": "night",
        "name": "夜景通透",
        "description": "夜间灯光清楚，暗部有细节。",
        "prompt": "控制车灯过曝与夜景噪点，保留真实灯组造型和暗部车身层次，不新增灯光。"
      },
      {
        "key": "detail",
        "name": "细节展示",
        "description": "清楚呈现内饰与工艺。",
        "prompt": "轻度提升已有内饰和部件纹理，准确色彩，不掩盖真实磨损或改变仪表信息。"
      },
      {
        "key": "cinema",
        "name": "电影路感",
        "description": "沉稳环境色与真实车身高光。",
        "prompt": "克制电影色调，保护车漆原色与镜面反射，不添加运动拖影或更换道路。"
      }
    ]
  },
  {
    "key": "interior",
    "name": "室内空间",
    "description": "保留房间布局、材质与真实采光。",
    "rule": "保持空间尺度、家具数量、门窗、墙面、装饰与布局原样，不扩大房间、不替换家具、不移除固定设施。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "interior",
    "portrait_controls": false,
    "sort_order": 180,
    "is_active": true,
    "styles": [
      {
        "key": "daylight",
        "name": "自然日光",
        "description": "均衡窗边高光与室内亮度。",
        "prompt": "平衡窗外高光与室内曝光，保留真实采光方向和窗景，不虚构室外内容。"
      },
      {
        "key": "warm",
        "name": "温暖居家",
        "description": "温和暖光与自然木材颜色。",
        "prompt": "温暖居家色彩，控制灯光黄色过量，保留木材、织物与墙面真实纹理。"
      },
      {
        "key": "neutral",
        "name": "中性设计",
        "description": "准确材料色彩与干净光线。",
        "prompt": "室内设计标准中性校色，保留墙面原色和材料差异，垂直线不扭曲。"
      },
      {
        "key": "hotel",
        "name": "酒店质感",
        "description": "柔和灯光与丰富材质层次。",
        "prompt": "协调酒店混合灯光与材质反射，保留床品、家具和空间实际布局，不添加设施。"
      },
      {
        "key": "realestate",
        "name": "房源清晰",
        "description": "清晰通透，真实呈现空间。",
        "prompt": "提升真实空间曝光与清楚度，避免过度广角效果，不遮盖实际瑕疵或改变窗外景观。"
      },
      {
        "key": "moody",
        "name": "氛围夜色",
        "description": "保留环境灯与柔和阴影。",
        "prompt": "保留原室内夜间氛围，压制灯具过曝，暗部有细节，不凭空开灯或新增光源。"
      }
    ]
  },
  {
    "key": "architecture",
    "name": "建筑外观",
    "description": "结构、立面材质与建筑线条准确呈现。",
    "rule": "保留建筑高度、层数、门窗数量、结构、立面材料与周边环境，不替换天空、不移除建筑、不补造结构。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "architecture",
    "portrait_controls": false,
    "sort_order": 190,
    "is_active": true,
    "styles": [
      {
        "key": "daylight",
        "name": "晴日清晰",
        "description": "真实天空与准确立面色。",
        "prompt": "中性日光校色，保留天空和建筑高光细节，材料颜色准确，结构线条保持。"
      },
      {
        "key": "dusk",
        "name": "蓝调时刻",
        "description": "协调蓝调环境与暖色灯光。",
        "prompt": "保留现场蓝调暮色，协调暖窗光，压制灯光过曝，不增加亮灯窗户。"
      },
      {
        "key": "texture",
        "name": "材质细节",
        "description": "石材、玻璃与金属细节清楚。",
        "prompt": "突出已有立面材质纹理与合理反射，避免过度锐化和重复窗格。"
      },
      {
        "key": "minimal",
        "name": "简洁灰调",
        "description": "克制色彩突出原建筑线条。",
        "prompt": "低饱和中性灰调，保护立面细节与建筑轮廓，不删减周围设施。"
      },
      {
        "key": "documentary",
        "name": "建筑纪实",
        "description": "准确曝光，保留现场信息。",
        "prompt": "真实纪实校色，保持建筑与环境实际状态，标识文字和结构不变。"
      },
      {
        "key": "mono",
        "name": "建筑黑白",
        "description": "丰富灰阶表现体积和秩序。",
        "prompt": "中性黑白建筑摄影，保留玻璃层次与结构线条，避免死黑与过曝。"
      }
    ]
  },
  {
    "key": "landscape",
    "name": "自然风光",
    "description": "保留山川、水面、天空与现场光线。",
    "rule": "保持山形、地貌、植被、水流、云层与地平线原样，不换天空、不新增日月星辰或山川，不生成虚构景观。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "landscape",
    "portrait_controls": false,
    "sort_order": 200,
    "is_active": true,
    "styles": [
      {
        "key": "natural",
        "name": "自然原色",
        "description": "真实天空与自然植被颜色。",
        "prompt": "自然风光原色，均衡曝光与白平衡，绿色和蓝色不过饱和，保留真实云层。"
      },
      {
        "key": "golden",
        "name": "金色时刻",
        "description": "克制金光与清晰远景层次。",
        "prompt": "保留原日照方向，以温和金色协调高光，远景层次清晰，不新增太阳或光束。"
      },
      {
        "key": "cool",
        "name": "冷静山水",
        "description": "清冷色调与通透空气感。",
        "prompt": "克制冷中性色调，水面和山体层次清楚，避免青色污染所有细节。"
      },
      {
        "key": "forest",
        "name": "林间层次",
        "description": "区分绿叶、树干和林下光。",
        "prompt": "控制绿色过饱和，分离树叶与树干层次，保留林下光影和自然雾气。"
      },
      {
        "key": "coastal",
        "name": "海岸通透",
        "description": "蓝色海水与真实浪花细节。",
        "prompt": "清透海岸色彩，保留海水蓝绿差异和浪花高光，岸线与云层不变。"
      },
      {
        "key": "mono",
        "name": "山川黑白",
        "description": "灰阶表现地貌和自然光。",
        "prompt": "黑白风光影调，保留山川纹理、云层和水面细节，不增加不存在的天气效果。"
      }
    ]
  },
  {
    "key": "city",
    "name": "城市街景",
    "description": "保留街道、招牌和建筑的真实信息。",
    "rule": "保持建筑、道路、车辆、行人与招牌文字原样，不删改纪实主体或增加虚构霓虹，不改变交通标志。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "city",
    "portrait_controls": false,
    "sort_order": 210,
    "is_active": true,
    "styles": [
      {
        "key": "daylight",
        "name": "日常街景",
        "description": "自然城市色彩与清晰空间。",
        "prompt": "城市日光中性校色，保护建筑和道路结构，招牌文字不重写。"
      },
      {
        "key": "night",
        "name": "夜色通透",
        "description": "控制灯光溢出，保留街景层次。",
        "prompt": "改善夜景混合光偏色，控制灯光过曝与噪点，保留实际霓虹颜色。"
      },
      {
        "key": "film",
        "name": "街头胶片",
        "description": "柔和反差与低饱和色彩。",
        "prompt": "克制街头胶片色彩，保留招牌、行人与车牌细节，不添加颗粒掩盖信息。"
      },
      {
        "key": "rain",
        "name": "雨夜光影",
        "description": "真实倒影与克制冷暖色。",
        "prompt": "保留已有雨水反射，协调冷暖灯光，不添加雨滴、湿地或虚构反射。"
      },
      {
        "key": "clean",
        "name": "建筑清爽",
        "description": "中性色与准确的城市线条。",
        "prompt": "清爽中性影调，平衡建筑明暗，保留城市线条与现场结构。"
      },
      {
        "key": "mono",
        "name": "街头黑白",
        "description": "丰富灰阶突出纪实瞬间。",
        "prompt": "中性黑白纪实影调，保留人物和交通细节，保护招牌信息不变。"
      }
    ]
  },
  {
    "key": "pet",
    "name": "宠物摄影",
    "description": "保留毛色、纹理与动物真实特征。",
    "rule": "保持宠物品种、体型、毛色花纹、眼睛颜色、耳鼻与四肢数量、项圈及姿势，不拟人化、不换品种。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "pet",
    "portrait_controls": false,
    "sort_order": 220,
    "is_active": true,
    "styles": [
      {
        "key": "natural",
        "name": "自然毛色",
        "description": "准确毛色与真实眼神。",
        "prompt": "自然白平衡，真实还原毛色和眼睛，轻柔整理拍摄浮尘，保留毛发方向。"
      },
      {
        "key": "bright",
        "name": "明亮萌宠",
        "description": "轻快曝光与清晰毛发。",
        "prompt": "明亮通透影调，保护白毛高光和黑毛暗部细节，不扩大眼睛。"
      },
      {
        "key": "warm",
        "name": "暖阳陪伴",
        "description": "温和暖光与自然环境色。",
        "prompt": "轻暖日光，宠物毛色保持真实，环境柔和，保留鼻头与胡须细节。"
      },
      {
        "key": "studio",
        "name": "棚拍质感",
        "description": "毛发分明，轮廓自然。",
        "prompt": "均衡棚拍光线，保留细毛与真实体型，背景内容不变，避免锐化光边。"
      },
      {
        "key": "outdoor",
        "name": "户外活力",
        "description": "自然绿意与真实动态。",
        "prompt": "户外自然色彩，减弱绿反光对毛色的污染，保持动作和四肢结构。"
      },
      {
        "key": "mono",
        "name": "宠物黑白",
        "description": "细腻灰阶与毛发层次。",
        "prompt": "黑白宠物肖像，保留毛发纹理和眼神，白毛不溢出黑毛不糊成块。"
      }
    ]
  },
  {
    "key": "plants",
    "name": "花卉植物",
    "description": "保留花瓣、叶脉与自然色彩。",
    "rule": "保持植物品种、花瓣数量形态、花蕊、叶脉、枝干和生长状态，不增加花朵、不改变植物结构。",
    "group": "scenes",
    "group_name": "空间与自然",
    "icon": "plants",
    "portrait_controls": false,
    "sort_order": 230,
    "is_active": true,
    "styles": [
      {
        "key": "botanical",
        "name": "植物原色",
        "description": "准确花色与清楚的自然结构。",
        "prompt": "植物标准原色，白平衡自然，花瓣与叶片颜色准确，保留花蕊和叶脉。"
      },
      {
        "key": "soft",
        "name": "柔光花卉",
        "description": "柔和高光与细腻花瓣质感。",
        "prompt": "柔和光线，花瓣高光有层次，不增加光晕或磨掉纹理。"
      },
      {
        "key": "fresh",
        "name": "清新绿意",
        "description": "清楚区分深浅绿与叶面质地。",
        "prompt": "清新自然绿色，分离叶片层次，保持叶面真实光泽，避免荧光绿色。"
      },
      {
        "key": "dark",
        "name": "暗调花艺",
        "description": "沉稳背景与真实花材细节。",
        "prompt": "原背景压低过亮区域，突出花材已有色彩，保持枝叶边缘与花器结构。"
      },
      {
        "key": "macro",
        "name": "微距纹理",
        "description": "保护花蕊、叶脉与露珠细节。",
        "prompt": "微距清晰层次，保留已有露珠与叶脉，不新增水珠、昆虫或纹理。"
      },
      {
        "key": "pastel",
        "name": "柔彩花束",
        "description": "协调花束色彩，花材数量不变。",
        "prompt": "柔和粉彩影调，保留花材真实颜色差异与数量，包装和丝带不变。"
      }
    ]
  },
  {
    "key": "event",
    "name": "会议活动",
    "description": "多人、舞台与现场信息完整保留。",
    "rule": "严格保持参会人物数量、身份、姿态、舞台布局、徽标、屏幕和标语文字，不改变纪实事实或增加人物。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "event",
    "portrait_controls": true,
    "sort_order": 240,
    "is_active": true,
    "styles": [
      {
        "key": "report",
        "name": "现场报道",
        "description": "自然准确的新闻纪实色彩。",
        "prompt": "纪实中性色彩，均衡曝光，保持全部人物和现场信息原样。"
      },
      {
        "key": "conference",
        "name": "会议标准",
        "description": "协调屏幕光与面部肤色。",
        "prompt": "修正会议混合光偏色，保护面部肤色与屏幕内容，屏幕文字不重写。"
      },
      {
        "key": "warm",
        "name": "暖场活动",
        "description": "温和暖光，保留现场气氛。",
        "prompt": "暖场氛围色彩，控制舞台红黄灯污染，保持人物自然肤色和服饰细节。"
      },
      {
        "key": "group",
        "name": "集体合影",
        "description": "逐人曝光均衡，面孔清晰。",
        "prompt": "均衡所有人物面部曝光，保留每个人身份与位置，不复制或替换面孔。"
      },
      {
        "key": "ceremony",
        "name": "仪式典礼",
        "description": "沉稳光色与礼服细节。",
        "prompt": "典礼摄影沉稳色彩，保护礼服、奖杯、证书和标语真实细节，不补造文字。"
      },
      {
        "key": "night",
        "name": "夜间活动",
        "description": "灯光克制，暗部信息完整。",
        "prompt": "控制夜间活动灯光过曝，保留真实灯色和人物暗部细节，避免涂抹观众。"
      }
    ]
  },
  {
    "key": "sports",
    "name": "运动摄影",
    "description": "动作、号码与装备细节保持真实。",
    "rule": "保留运动员身份、动作、身体比例、球具、赛场、成绩牌与号码，不修改比赛状态、结果或增加速度特效。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "sports",
    "portrait_controls": true,
    "sort_order": 250,
    "is_active": true,
    "styles": [
      {
        "key": "action",
        "name": "自然动作",
        "description": "清楚动态轮廓与真实肤色。",
        "prompt": "自然运动色彩，轻度改善已有边缘清晰度，保护肢体动作与器材结构。"
      },
      {
        "key": "outdoor",
        "name": "户外赛场",
        "description": "真实草坪与均衡日光。",
        "prompt": "户外中性日光，草坪不过饱和，皮肤不染绿，保留号码和赛场标识。"
      },
      {
        "key": "indoor",
        "name": "室内体育",
        "description": "校正场馆混合光，球衣准确。",
        "prompt": "修正体育馆混合光偏色，保护球衣原色、号码与地板细节，不替换灯光。"
      },
      {
        "key": "contrast",
        "name": "力量光影",
        "description": "有力但克制的真实明暗层次。",
        "prompt": "增强合理肌肉与服饰光影层次，保持真实体形与动作，不塑造不存在的肌肉。"
      },
      {
        "key": "team",
        "name": "团队比赛",
        "description": "逐人色彩一致，身份完整。",
        "prompt": "统一全组白平衡与曝光，保留每位运动员身份、队服和相互遮挡。"
      },
      {
        "key": "mono",
        "name": "竞技黑白",
        "description": "灰阶突出动作与赛场层次。",
        "prompt": "黑白竞技纪实影调，保护动作边缘、号码和球具，不增加运动拖影。"
      }
    ]
  },
  {
    "key": "concert",
    "name": "舞台演出",
    "description": "尊重舞台灯色，保护人物和服装细节。",
    "rule": "保持演员身份、人数、姿势、乐器、话筒和舞台结构，不改变演出动作，不增删灯具、观众与文字。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "concert",
    "portrait_controls": true,
    "sort_order": 260,
    "is_active": true,
    "styles": [
      {
        "key": "live",
        "name": "现场原色",
        "description": "保留真实舞台灯光的演出感。",
        "prompt": "保留现场舞台灯色，控制高光溢出，面部和服装细节清楚，不消除全部彩光。"
      },
      {
        "key": "skin",
        "name": "肤色协调",
        "description": "减弱过强色偏，保留现场氛围。",
        "prompt": "适度减弱舞台色光造成的过强肤色偏色，仍保留真实照明方向和气氛。"
      },
      {
        "key": "theatre",
        "name": "剧场层次",
        "description": "礼服、妆容与暗部细节清楚。",
        "prompt": "细腻剧场影调，保护舞台妆容、礼服、服装纹理与表演表情。"
      },
      {
        "key": "pop",
        "name": "流行舞台",
        "description": "鲜明灯色与清楚主体。",
        "prompt": "鲜明但不过饱和的舞台色彩，保护主体轮廓，保留真实灯牌和屏幕文字。"
      },
      {
        "key": "spotlight",
        "name": "聚光时刻",
        "description": "控制聚光高光，暗部仍有层次。",
        "prompt": "压制已有聚光灯造成的过亮区域，保留黑衣与背景层次，不新增光束。"
      },
      {
        "key": "mono",
        "name": "舞台黑白",
        "description": "灰阶突出表情和演出动作。",
        "prompt": "黑白舞台纪实影调，保留人物表情、乐器结构与真实舞台布局。"
      }
    ]
  },
  {
    "key": "wedding_report",
    "name": "婚礼纪实",
    "description": "保留仪式、宾客与真实情绪。",
    "rule": "保持新人和宾客身份、人数、互动动作、仪式布局、婚戒与礼服，不增删人物或改变纪实瞬间。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "wedding_report",
    "portrait_controls": true,
    "sort_order": 270,
    "is_active": true,
    "styles": [
      {
        "key": "documentary",
        "name": "真实纪实",
        "description": "自然肤色与现场光线。",
        "prompt": "自然婚礼纪实色彩，保留现场光源与真实表情，白纱层次完整。"
      },
      {
        "key": "warm",
        "name": "温暖仪式",
        "description": "温和环境光与喜悦氛围。",
        "prompt": "温暖仪式影调，控制黄光溢出，肤色自然，保留戒指与装饰细节。"
      },
      {
        "key": "classic",
        "name": "经典婚礼",
        "description": "准确白纱与稳定肤色。",
        "prompt": "经典婚礼中性色调，平衡白纱高光和西服暗部，逐人保留自然肤色。"
      },
      {
        "key": "film",
        "name": "纪实胶片",
        "description": "柔和反差与耐看的色彩。",
        "prompt": "克制婚礼胶片色彩，柔和高光，保护人物表情与背景宾客细节。"
      },
      {
        "key": "evening",
        "name": "晚宴光影",
        "description": "协调混合灯光与面部曝光。",
        "prompt": "平衡晚宴混合灯光，控制红黄偏色，保持蜡烛和舞台灯真实氛围。"
      },
      {
        "key": "mono",
        "name": "情绪黑白",
        "description": "丰富灰阶记录真实情绪。",
        "prompt": "黑白婚礼纪实，保护眼神、手部和泪光等已有细节，不新增表情或情绪。"
      }
    ]
  },
  {
    "key": "restoration",
    "name": "老照片修复",
    "description": "清理扫描损伤，尊重历史面貌与信息。",
    "rule": "保持原人物身份、年龄、服饰、建筑、文字与年代特征；仅依据可见信息清理划痕、折痕和污点，不补造无法辨识的人脸或文字。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "restoration",
    "portrait_controls": false,
    "sort_order": 280,
    "is_active": true,
    "styles": [
      {
        "key": "faithful",
        "name": "忠实修复",
        "description": "保留原始黑白或彩色影调。",
        "prompt": "忠实保留原照片色彩类型和年代影调，轻度清理扫描浮尘与划痕，无法确认的细节不补造。"
      },
      {
        "key": "clean",
        "name": "划痕清理",
        "description": "去除扫描污点与局部折痕。",
        "prompt": "谨慎减轻可识别的纸面划痕、折痕与扫描污点，保护皮肤纹理、衣纹和历史标记。"
      },
      {
        "key": "faded",
        "name": "褪色校正",
        "description": "平衡褪色与偏色，色彩克制。",
        "prompt": "对已是彩色的老照片进行克制褪色校正，保持原有颜色线索；黑白照片保持黑白。"
      },
      {
        "key": "contrast",
        "name": "层次恢复",
        "description": "恢复可见明暗层次，避免过锐。",
        "prompt": "改善褪色导致的低反差，保留纸面质感与可见细节，不生成不存在的五官和文字。"
      },
      {
        "key": "sepia",
        "name": "温暖旧影",
        "description": "保留温暖旧照片的纪念感。",
        "prompt": "保留原有暖棕或泛黄旧影氛围，减弱不均匀色斑，保护历史服饰和面貌。"
      },
      {
        "key": "colorize",
        "name": "参考上色",
        "description": "依据线索推测上色，需人工确认。",
        "prompt": "依据已有灰阶与时代线索进行克制参考上色；颜色属于推测，不声称历史真实。保留身份、衣物、建筑结构，不新增物体。"
      }
    ]
  },
  {
    "key": "document",
    "name": "文档与画作",
    "description": "文稿、书页、绘画与收藏品的忠实翻拍整理。",
    "rule": "严格保持全部文字、数字、签名、印章、图案和笔触，不增删或重写内容，不推测缺失字词，不改变凭据、证件或文件的实质信息。",
    "group": "documentary",
    "group_name": "纪实与修复",
    "icon": "document",
    "portrait_controls": false,
    "sort_order": 290,
    "is_active": true,
    "styles": [
      {
        "key": "neutral",
        "name": "忠实原色",
        "description": "准确纸张、颜料与墨色。",
        "prompt": "中性校色，保留纸张真实颜色、颜料和墨迹，所有文字与图案位置不变。"
      },
      {
        "key": "even",
        "name": "均匀照明",
        "description": "减轻拍摄光斑与不均匀照明。",
        "prompt": "均衡可见光照不匀和拍摄阴影，保留纸张纹理与全部内容，不抹掉印章或注释。"
      },
      {
        "key": "paper",
        "name": "纸面质感",
        "description": "清楚呈现纸张和笔触。",
        "prompt": "细腻呈现已有纸纹、绘画笔触与墨色层次，不补造缺失细节，不过度锐化。"
      },
      {
        "key": "art",
        "name": "艺术复制",
        "description": "准确画作颜色与画布纹理。",
        "prompt": "忠实艺术复制色彩，保留画布纹理、作者笔触、签名及边框，避免风格化重绘。"
      },
      {
        "key": "archive",
        "name": "档案整理",
        "description": "克制清理浮尘，保护原始记录。",
        "prompt": "仅减轻翻拍浮尘和轻微光色偏差，保留历史污迹、编号、印章、文字与年代质感。"
      },
      {
        "key": "readable",
        "name": "阅读清晰",
        "description": "提高已有字迹的局部对比。",
        "prompt": "轻度改善已有文字的明暗对比和拍摄清晰度，禁止重写、补全、修改文字或数字；模糊内容保留原状供人工核对。"
      }
    ]
  }
]
''')
TIERS = [
    {"key":"standard","name":"普修","description":"曝光、白平衡与轻微瑕疵，适合整组批量。",
     "prompt":"轻度改善曝光、白平衡与临时小瑕疵，保持自然肤色。保留痣、胎记、雀斑及可识别特征。",
     "object_prompt":"轻度改善曝光、白平衡与可明确辨认的拍摄浮尘，保持主体原色、几何结构和材质纹理，不替换细节。"},
    {"key":"refined","name":"精修","description":"细致调整局部光色、材质与主体细节。",
     "prompt":"细致处理临时瑕疵、轻度黑眼圈与不均匀肤色，令脸、颈、手臂过渡自然；保护毛孔、细小纹理与服装细节，光影柔和连续，不改变五官和体形。",
     "object_prompt":"细致平衡局部曝光、反光、偏色与可明确辨认的拍摄浮尘，保留材质与轮廓细节；不改变真实损伤、结构、商品颜色、标签、文字或场景事实，不补造模糊信息。"},
]
_BUILTINS = {c["key"]: c for c in CATEGORY_DATA}
_GENTLE_KEYS = {"children", "newborn"}

def active_category_keys():
    from .models import PhotoCategory
    return set(PhotoCategory.objects.filter(is_active=True).values_list("key", flat=True))

def get_category(key, include_inactive=False):
    from .models import PhotoCategory
    rows = PhotoCategory.objects.filter(key=key)
    if not include_inactive:
        rows = rows.filter(is_active=True)
    return rows.first()

def is_portrait_category(key):
    row = get_category(key, include_inactive=True)
    return row.portrait_controls if row else _BUILTINS.get(key, {}).get("portrait_controls", True)

def category_public_data(category, styles=None):
    return {
        "key": category.key, "name": category.name, "description": category.description,
        "group": category.group, "group_name": category.group_name, "icon": category.icon,
        "portrait_controls": category.portrait_controls, "gentle_only": category.key in _GENTLE_KEYS,
        "sort_order": category.sort_order, "is_active": category.is_active,
        "styles": styles or [],
    }

def public_catalog():
    from .models import PhotoCategory, RecipeTemplate
    templates = list(RecipeTemplate.objects.filter(status="published").order_by("category", "style_key", "tier"))
    by_category = {}
    for template in templates:
        by_category.setdefault(template.category, []).append(template)
    categories = []
    group_map = {}
    template_count = 0
    for category in PhotoCategory.objects.filter(is_active=True).order_by("sort_order", "name", "key"):
        rows = by_category.get(category.key, [])
        if not rows:
            continue
        defaults = {s["key"]: s for s in _BUILTINS.get(category.key, {}).get("styles", [])}
        styles = []
        seen = set()
        # Keep the curated order for built-in styles, then place published custom styles after them.
        order = {key: index for index, key in enumerate(defaults)}
        rows.sort(key=lambda t: (order.get(t.style_key, 10000), t.style_name, t.style_key, t.tier))
        for template in rows:
            if template.style_key in seen:
                continue
            seen.add(template.style_key)
            style = defaults.get(template.style_key, {})
            styles.append({"key": template.style_key, "name": template.style_name,
                           "description": style.get("description", "平台发布的专属风格配方")})
        template_count += len(rows)
        categories.append(category_public_data(category, styles))
        group_map.setdefault(category.group, {"key": category.group, "name": category.group_name})
    return {"categories": categories,
            "groups": list(group_map.values()),
            "tiers": [{k:v for k,v in tier.items() if k not in ("prompt", "object_prompt")} for tier in TIERS],
            "summary": {"categories":len(categories), "styles":sum(len(c["styles"]) for c in categories), "templates":template_count}}

def template_rows():
    for category in CATEGORY_DATA:
        for tier in TIERS:
            # Restoration is a preservation workflow: beauty-retouch instructions would erase historical detail.
            portrait = category["portrait_controls"] and category["key"] != "restoration"
            base = BASE_PROMPT if portrait else OBJECT_BASE_PROMPT
            tier_prompt = tier["prompt"] if portrait else tier["object_prompt"]
            if category["key"] in _GENTLE_KEYS:
                tier_prompt = ("轻度平衡整张曝光与白平衡，保留年龄、皮肤原生纹理、胎记和细绒毛，不成人化、不美妆、不改变面部结构。" if tier["key"]=="standard" else "在轻度自然修饰范围内逐处细致平衡局部光色与临时小瑕疵，保护脸颈手部过渡、皮肤纹理、胎记和细绒毛；不去龄、不成人化、不美妆、不改变五官和体形。")
            for style in category["styles"]:
                yield {
                    "category":category["key"], "tier":tier["key"], "style_key":style["key"],
                    "style_name":style["name"], "name":category["name"]+" · "+tier["name"]+" · "+style["name"],
                    "prompt":"\n".join([base, category["rule"], tier_prompt, style["prompt"]]),
                    "status":"published",
                }

