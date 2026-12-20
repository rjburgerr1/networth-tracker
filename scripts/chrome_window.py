"""Open a Chrome window that a script controls. Shared by the balance scripts."""

import subprocess

from selenium import webdriver
from selenium.webdriver.chrome.service import Service


def open_chrome(options=None):
    """On Windows, Ctrl+C would also stop the ChromeDriver process, leaving nothing to
    close the window with, so ChromeDriver is shielded from it."""
    flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    return webdriver.Chrome(options=options, service=Service(popen_kw={"creation_flags": flags}))
