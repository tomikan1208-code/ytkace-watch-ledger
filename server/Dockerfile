FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir 'gunicorn>=23,<24' && useradd -u 10001 -M ledger && mkdir /data && chown ledger /data
COPY app.py /app/
USER ledger
ENV LEDGER_DB=/data/ledger.sqlite3
EXPOSE 8080
CMD ["gunicorn", "--bind=0.0.0.0:8080", "--threads=4", "app:from_env()"]
