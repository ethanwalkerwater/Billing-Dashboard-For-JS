"""把思源黑体裁成只含页面用到的字，输出到 web/fonts/（不进 Git）。换名单后、部署前跑一次。

电视浏览器的系统字体常常没有粗体、字形也不齐，所以页面自带字体。思源黑体 OFL 授权，可以随网页分发。
运行：python3 -m pip install fonttools brotli && python3 apps/student-countdown/scripts/subset-fonts.py
字体位置可用环境变量 SOURCE_HAN_DIR 改，默认 ~/Library/Fonts。
"""
import os
from fontTools import subset

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, '..', 'web')
SRC = os.environ.get('SOURCE_HAN_DIR', os.path.expanduser('~/Library/Fonts'))
FACES = {'400': 'SourceHanSansCN-Regular.otf', '700': 'SourceHanSansCN-Bold.otf'}

text = ''.join(chr(c) for c in range(0x20, 0x7f))  # 全部 ASCII：英文科目、数字
for name in ('students.js', 'index.html'):
    with open(os.path.join(WEB, name), encoding='utf-8') as f:
        text += f.read()
text += '日一二三四五六'  # 星期，index.html 里没有全
chars = ''.join(sorted(set(text)))

out = os.path.join(WEB, 'fonts')
os.makedirs(out, exist_ok=True)
for weight, file in FACES.items():
    for flavor in ('woff2', 'woff'):
        opts = subset.Options()
        opts.flavor = flavor
        opts.layout_features = ['*']
        font = subset.load_font(os.path.join(SRC, file), opts)
        sub = subset.Subsetter(opts)
        sub.populate(text=chars)
        sub.subset(font)
        path = os.path.join(out, 'sc-%s.%s' % (weight, flavor))
        subset.save_font(font, path, opts)
        print(path, os.path.getsize(path) // 1024, 'KB')
