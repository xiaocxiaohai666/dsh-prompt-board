## 4. 用 API 跑工作流

三个端点：

| 端点 | 方法 | 作用 |
|---|---|---|
| `/prompt` | POST | 提交 API 格式工作流，返回 `prompt_id` |
| `/history/{prompt_id}` | GET | 查状态与输出，节点跑完才出现 `outputs` |
| `/view?filename=&subfolder=&type=output` | GET | 取图片字节 |

提交体是 `{"prompt": <工作流 dict 本身>, "client_id": "<任意字符串>"}`。注意外层键叫 `prompt`，里面装的是整份工作流，不是提示词。

```python
import json, time, os, urllib.request, urllib.parse, uuid

HOST = 'http://127.0.0.1:8188'
WF   = r'$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版.json'
OUT  = r'$OUT_DIR'  # 唯一出图点，图原生落这里

wf = json.load(open(WF, encoding='utf-8'))
wf['4']['inputs']['prompt'] = '银发少女站在雨夜霓虹街头，电影感光效，写实风格'
wf['6']['inputs']['seed']   = 123456789
wf['8']['inputs']['filename_prefix'] = 'qwen21_test'

req = urllib.request.Request(
    HOST + '/prompt',
    data=json.dumps({'prompt': wf, 'client_id': uuid.uuid4().hex}).encode(),
    headers={'Content-Type': 'application/json'})
pid = json.load(urllib.request.urlopen(req))['prompt_id']
print('prompt_id', pid)

deadline = time.time() + 600
while True:
    h = json.load(urllib.request.urlopen(f'{HOST}/history/{pid}'))
    entry = h.get(pid)
    if entry and entry.get('outputs'):
        break
    if time.time() > deadline:
        raise TimeoutError('10 分钟没出图，去看 ComfyUI 控制台')
    time.sleep(2)

for node_out in entry['outputs'].values():
    for img in node_out.get('images', []):
        q = urllib.parse.urlencode({'filename': img['filename'],
                                    'subfolder': img.get('subfolder', ''),
                                    'type': img.get('type', 'output')})
        data = urllib.request.urlopen(f'{HOST}/view?{q}').read()
        dst = os.path.join(OUT, img['filename'])
        open(dst, 'wb').write(data)
        print(dst, len(data) // 1024, 'KB')
```

要点：

- 提交失败先看返回体里的 `node_errors`，它直接指出哪个节点的哪个字段不合法（缺模型文件最常见）。
- 队列里还有任务时 `/prompt` 照样收，`prompt_id` 有效但 `outputs` 迟迟不出现，不是超时逻辑有问题。
- `SaveImage` 的 `filename_prefix` 决定文件名，换模型时改成能一眼认出的前缀（现有习惯：Qwen 用 `qwen21uc_nsfw`、MOSS 用 `moss_image`、对比实验用 `cmp_`）。
- 取图优先用 `/history` 返回的 `filename`，不要自己拼 `ComfyUI\output\` 路径 —— 轮转与子目录会让人猜错。
- **图由 ComfyUI 原生落 `output\`，不搬运、不复制到别处**。上面示例里的 `/view` 拉取只是演示如何从 API 取图数据；实际出图无需另存，回报 seed、所用模型与 output 里的实际路径即可。
