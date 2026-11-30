FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY requirements_versions.txt .
RUN pip install --no-cache-dir -r requirements_versions.txt
COPY launch.py webui.py images_api.py api_settings.py ./
COPY templates/ templates/
COPY static/ static/
RUN install -d -m 0700 -o 65534 -g 65534 /app/.fooocus-state
USER 65534:65534
EXPOSE 7865
CMD ["python", "launch.py", "--host", "0.0.0.0", "--port", "7865"]
