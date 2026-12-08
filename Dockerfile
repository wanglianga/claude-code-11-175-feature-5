# 休假代办工作台 —— 纯 Python 标准库，无第三方运行时依赖。
FROM python:3.12-slim

WORKDIR /app
COPY data ./data
COPY server ./server
COPY site ./site
# records/ 由容器内运行时创建，用于持久化委托状态（授权/撤权/草稿/发件/接手）。
RUN mkdir -p records

EXPOSE 8000
# 监听 0.0.0.0 以便端口映射；账号、事务与延迟配置见 data/lab.json。
CMD ["python3", "server/lab.py", "--host", "0.0.0.0", "--port", "8000"]
